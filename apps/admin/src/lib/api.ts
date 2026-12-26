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

let accessToken: string | null = null;
let inflight: Promise<Session | null> | null = null;

export interface Staff {
  id: string;
  email: string;
  name: string;
  role: string;
  permissions?: string[];
  /** When the profile picture last changed, or null when there is none. */
  avatarVersion?: number | null;
}
export interface Session {
  accessToken: string;
  expiresIn: number;
  staff: Staff;
  /** how long the console may sit idle before signing the person out, set on the API (SEC-12) */
  idleSeconds?: number;
}

async function fail(res: Response): Promise<ApiError> {
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // a gateway error page is not JSON: the error below falls back to a plain message
  }
  return new ApiError(
    res.status,
    typeof body.code === 'string' ? body.code : `HTTP_${res.status}`,
    typeof body.detail === 'string'
      ? body.detail
      : res.status >= 500
        ? 'Something went wrong on our side. Please try again'
        : 'The request could not be completed',
  );
}

export const setAccessToken = (t: string | null) => {
  accessToken = t;
};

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
      if (i + 1 >= attempts) throw new ApiError(0, 'NETWORK_ERROR', NETWORK_MSG);
    }
  }
  throw new ApiError(0, 'NETWORK_ERROR', NETWORK_MSG);
}

// Only a clear answer from the API (401/403) ends the session. A network blip, a 5xx or a rate-limit answer, such as
// while a sleeping API wakes up, is retried rather than signing the person out on reload.
export function renew(): Promise<Session | null> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await wait(attempt * 1500);
        let res: Response;
        try {
          res = await fetch(`${API_URL}/admin/auth/refresh`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
        } catch {
          continue;
        }
        if (res.ok) {
          const s = (await res.json()) as Session;
          accessToken = s.accessToken;
          return s;
        }
        if (res.status >= 500 || res.status === 429) continue;
        accessToken = null;
        return null;
      }
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export async function post<T>(path: string, body: unknown, withCookie = false): Promise<T> {
  const res = await safeFetch(`${API_URL}${path}`, {
    method: 'POST',
    credentials: withCookie ? 'include' : 'omit',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw await fail(res);
  return bodyOf<T>(res);
}

export const qs = (q: Record<string, string | number | undefined>): string => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, String(v));
  const t = p.toString();
  return t ? `?${t}` : '';
};

/**
 * A successful reply's data: nothing for a 204 or an empty body. Reading an empty body as JSON throws "Unexpected
 * end of JSON input", which turned a saved action into "Something went wrong".
 */
async function bodyOf<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export async function get<T>(path: string): Promise<T> {
  const call = () =>
    safeFetch(
      `${API_URL}${path}`,
      { headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {} },
      true,
    );
  let res = await call();
  if (res.status === 401 && (await renew())) res = await call();
  if (!res.ok) throw await fail(res);
  return bodyOf<T>(res);
}

export async function patch(path: string, body: unknown): Promise<void> {
  const call = () =>
    safeFetch(`${API_URL}${path}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify(body),
    });
  let res = await call();
  if (res.status === 401 && (await renew())) res = await call();
  if (!res.ok) throw await fail(res);
}

export async function act<T = void>(
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const call = () =>
    safeFetch(`${API_URL}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let res = await call();
  if (res.status === 401 && (await renew())) res = await call();
  if (!res.ok) throw await fail(res);
  return bodyOf<T>(res);
}

export async function download(path: string, fallbackName: string): Promise<void> {
  const call = () =>
    safeFetch(
      `${API_URL}${path}`,
      { headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {} },
      true,
    );
  let res = await call();
  if (res.status === 401 && (await renew())) res = await call();
  if (!res.ok) throw await fail(res);
  const name =
    /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName;
  const href = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export async function fetchBlob(path: string): Promise<Blob> {
  const call = () =>
    safeFetch(
      `${API_URL}${path}`,
      { headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {} },
      true,
    );
  let res = await call();
  if (res.status === 401 && (await renew())) res = await call();
  if (!res.ok) throw await fail(res);
  return res.blob();
}
