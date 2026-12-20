import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Env } from '../config/env.js';
import {
  type ProviderAccount,
  type ProviderNotice,
  type ProviderPayment,
  VirtualAccountProvider,
  VirtualAccountProviderError,
} from './provider.js';

const SHARED = 'default';
/** A delivery signed longer ago than this is refused, so a captured one cannot be replayed later. */
const REPLAY_WINDOW_MS = 5 * 60_000;

const ACCOUNT_STATUS: Record<string, ProviderAccount['status']> = {
  good: 'active',
  warn: 'suspended',
  bad: 'closed',
};
const PAYMENT_STATUS: Record<string, ProviderPayment['status']> = {
  good: 'received',
  warn: 'review',
  bad: 'reversed',
};

const header = (h: Record<string, string | string[] | undefined>, name: string) => {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
};

/**
 * The Mtech Public API (https://dev-docs.mtechnoblehub.com). Bearer secret key, JSON, 60 requests a minute per key.
 * Webhooks are signed with HMAC-SHA256 over "{timestamp}.{raw body}".
 */
export class MtechProvider extends VirtualAccountProvider {
  readonly name = 'mtech';
  private readonly base: string;
  private readonly keys = new Map<string, string>(); // connection -> secret key
  private readonly sharedKey: string | undefined;
  private readonly webhookSecrets: string[];

  constructor(env: Env) {
    super();
    this.base = env.MTECH_BASE_URL.replace(/\/$/, '');
    this.sharedKey = env.MTECH_SECRET_KEY;
    if (this.sharedKey) this.keys.set(SHARED, this.sharedKey);
    if (env.MTECH_BANK_KEYS) {
      for (const [bank, key] of Object.entries(
        JSON.parse(env.MTECH_BANK_KEYS) as Record<string, string>,
      ))
        this.keys.set(bank, key);
    }
    this.webhookSecrets = (env.MTECH_WEBHOOK_SECRETS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  connectionFor(bankKey: string): string | null {
    if (this.keys.has(bankKey) && bankKey !== SHARED) return bankKey;
    return this.sharedKey ? SHARED : null;
  }

  connections(): string[] {
    return [...this.keys.keys()];
  }

  private async call(connection: string, path: string, init: RequestInit = {}) {
    const key = this.keys.get(connection);
    if (!key) throw new VirtualAccountProviderError(`No Mtech key for "${connection}"`, false);
    const res = await fetch(`${this.base}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(10_000),
    }).catch((e: unknown) => {
      throw new VirtualAccountProviderError(
        `Mtech is unreachable: ${e instanceof Error ? e.message : String(e)}`,
      );
    });
    const body: any = await res.json().catch(() => ({}));
    if (res.status === 429) throw new VirtualAccountProviderError('Mtech rate limit reached');
    if (res.status >= 500) throw new VirtualAccountProviderError(`Mtech error ${res.status}`);
    if (res.status === 401)
      throw new VirtualAccountProviderError(
        `Mtech refused the API key: ${body?.error ?? 'unauthorised'}`,
        false,
      );
    return { status: res.status, body };
  }

  async createAccount(bankKey: string, i: { name: string; reference: string }) {
    const connection = this.connectionFor(bankKey);
    if (!connection)
      throw new VirtualAccountProviderError(`No Mtech connection for bank "${bankKey}"`, false);
    const { status, body } = await this.call(connection, '/v1/accounts', {
      method: 'POST',
      body: JSON.stringify({ type: 'static', name: i.name, reference: i.reference }),
    });
    if (status >= 400 || typeof body?.number !== 'string' || !body.id)
      throw new VirtualAccountProviderError(
        `Mtech refused the account: ${body?.error ?? `status ${status}`}`,
        false,
      );
    return {
      providerAccountId: String(body.id),
      accountNumber: body.number,
      accountName: typeof body.name === 'string' ? body.name : i.name,
      status: ACCOUNT_STATUS[body.status] ?? 'active',
    };
  }

  async listPayments(connection: string): Promise<ProviderPayment[]> {
    const { status, body } = await this.call(connection, '/v1/payments');
    if (status >= 400 || !Array.isArray(body))
      throw new VirtualAccountProviderError(
        `Could not list Mtech payments: ${body?.error ?? `status ${status}`}`,
      );
    const out: ProviderPayment[] = [];
    for (const p of body as any[]) {
      const naira = Number(p?.amountValue);
      if (!p?.id || typeof p.accountNumber !== 'string' || !Number.isFinite(naira) || naira <= 0)
        continue;
      out.push({
        providerPaymentId: String(p.id),
        accountNumber: p.accountNumber,
        payerName: typeof p.customer === 'string' ? p.customer.slice(0, 200) : null,
        reference: typeof p.ref === 'string' ? p.ref.slice(0, 200) : null,
        // Mtech reports whole naira
        amountKobo: BigInt(Math.round(naira * 100)),
        status: PAYMENT_STATUS[p.status] ?? 'review',
        receivedAt: p.receivedAt ? new Date(p.receivedAt) : new Date(),
      });
    }
    return out;
  }

  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    now: Date,
  ): ProviderNotice | null {
    const timestamp = header(headers, 'x-mtech-timestamp');
    const signature = (header(headers, 'x-mtech-signature') ?? '').replace(/^sha256=/, '');
    if (!timestamp || !/^\d{10,16}$/.test(timestamp) || !/^[0-9a-f]{64}$/i.test(signature))
      return null;
    if (Math.abs(now.getTime() - Number(timestamp)) > REPLAY_WINDOW_MS) return null;
    const received = Buffer.from(signature.toLowerCase(), 'hex');
    const genuine = this.webhookSecrets.some((secret) => {
      const expected = createHmac('sha256', secret)
        .update(`${timestamp}.`)
        .update(rawBody)
        .digest();
      return expected.length === received.length && timingSafeEqual(expected, received);
    });
    if (!genuine) return null;
    let body: any;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return null;
    }
    const type = typeof body?.event === 'string' ? body.event : header(headers, 'x-mtech-event');
    if (!type) return null;
    // Mtech sends no delivery id; the body's own hash keeps a redelivery of the same notice from counting twice.
    return {
      eventKey: `${type}:${createHash('sha256').update(rawBody).digest('hex')}`,
      type,
      accountNumber: typeof body.account === 'string' ? body.account : null,
    };
  }
}
