export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000').replace(
  /\/$/,
  '',
);

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface PartnerProfile {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  category: string;
  organizationName: string | null;
  locationState: string | null;
  /** with the State, places the partner in their LGA's community */
  locationLga: string | null;
  communityId: string | null;
  locationCity: string | null;
  referralCode: string;
  partnerReferralCode: string | null;
  codeLocked: boolean;
  commissionBps: number;
  status: 'active' | 'suspended';
  onboardingStage:
    | 'applied'
    | 'kyc_review'
    | 'agreement_pending'
    | 'training_pending'
    | 'active'
    | 'rejected';
  lifecycleStatus:
    | 'active'
    | 'underperforming'
    | 'inactive_30d'
    | 'dormant_60d'
    | 'suspended'
    | 'terminated';
  tier: 'registered' | 'bronze' | 'silver' | 'gold' | 'platinum' | 'elite';
  isCertified: boolean;
  kycStatus: 'pending' | 'submitted' | 'approved' | 'correction_requested' | 'rejected';
  kycNotes: string | null;
  bankName: string | null;
  bankAccountNo: string | null;
  bankAccountName: string | null;
  payoutAccountType: 'bank' | 'virtual';
  bankVerified: boolean;
  agreementVersion: string | null;
  agreementSignedAt: string | null;
  trainingCompletedAt: string | null;
  activatedAt: string | null;
}

export interface PartnerSession {
  accessToken: string;
  expiresIn: number;
  partner: PartnerProfile;
}

let accessToken: string | null = null;
let inflight: Promise<PartnerSession | null> | null = null;

export const setAccessToken = (t: string | null) => {
  accessToken = t;
};

/**
 * Error wording in the page's language: set by the i18n bridge. For a code the messages name, their wording; for any
 * other, the API's own (English) explanation. English pages always show the API's wording, which can be more exact.
 */
let translateError: ((code: string) => string | null) | null = null;
export const setErrorTranslator = (fn: ((code: string) => string | null) | null) => {
  translateError = fn;
};
const say = (code: string, fallback: string) => translateError?.(code) ?? fallback;

async function fail(res: Response): Promise<ApiError> {
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // ignore non-json gateway errors
  }
  const code = typeof body.code === 'string' ? body.code : `HTTP_${res.status}`;
  return new ApiError(
    res.status,
    code,
    say(
      res.status >= 500 ? 'SERVER' : code,
      typeof body.detail === 'string'
        ? body.detail
        : res.status >= 500
          ? 'Something went wrong on our side. Please try again.'
          : 'The request could not be completed.',
    ),
  );
}

export function renew(): Promise<PartnerSession | null> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await fetch(`${API_URL}/partner/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (res.ok) {
        const s = (await res.json()) as PartnerSession;
        accessToken = s.accessToken;
        return s;
      }
      accessToken = null;
      return null;
    } catch {
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TRANSIENT_STATUS = new Set([502, 503, 504]);
const NETWORK_MSG = 'Could not reach the server. Check your connection or try again in a moment.';

async function safeFetch(url: string, init?: RequestInit, retryable = false): Promise<Response> {
  const attempts = retryable ? 2 : 1;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await wait(600);
    try {
      const res = await fetch(url, init);
      if (retryable && i + 1 < attempts && TRANSIENT_STATUS.has(res.status)) continue;
      return res;
    } catch {
      if (i + 1 >= attempts)
        throw new ApiError(0, 'NETWORK_ERROR', say('NETWORK_ERROR', NETWORK_MSG));
    }
  }
  throw new ApiError(0, 'NETWORK_ERROR', say('NETWORK_ERROR', NETWORK_MSG));
}

/**
 * A successful reply's data: nothing for a 204 or an empty body. Reading an empty body as JSON throws "Unexpected
 * end of JSON input", which turned a saved action into "Something went wrong".
 */
async function bodyOf<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export async function postPublic<T>(path: string, body: unknown, withCookie = true): Promise<T> {
  const res = await safeFetch(`${API_URL}${path}`, {
    method: 'POST',
    credentials: withCookie ? 'include' : 'omit',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await fail(res);
  return bodyOf<T>(res); // nothing to say for a 204 (e.g. a password reset)
}

async function authed<T>(method: string, path: string, body?: unknown): Promise<T> {
  const run = () =>
    safeFetch(
      `${API_URL}${path}`,
      {
        method,
        credentials: 'include',
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      method === 'GET',
    );

  let res = await run();
  if (res.status === 401) {
    const renewed = await renew();
    if (renewed) res = await run();
  }
  if (!res.ok) throw await fail(res);
  return bodyOf<T>(res);
}

/**
 * The last response for each GET path, so a page opened again shows what it had at once while the
 * fresh copy loads, instead of a blank skeleton on every visit.
 */
const lastGet = new Map<string, unknown>();

export const peek = <T>(path: string): T | null => (lastGet.get(path) as T | undefined) ?? null;

export const get = async <T>(path: string) => {
  const data = await authed<T>('GET', path);
  lastGet.set(path, data);
  return data;
};

export const act = async <T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => {
  const data = await authed<T>(method, path, body);
  lastGet.clear();
  return data;
};

export const clearCache = () => lastGet.clear();
