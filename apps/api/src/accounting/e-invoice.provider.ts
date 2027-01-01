import type { Env } from '../config/env.js';

/** What came back for an e-invoice that NRS took. */
export interface EInvoiceReceipt {
  reference: string;
  /** as the provider returned it: a picture in Base64, or the text to draw */
  qrCode: string | null;
}

export class EInvoiceError extends Error {
  constructor(
    message: string,
    readonly kind:
      | 'refused' // NRS or the provider said no: the document has to change
      | 'not_sent' // it never left, such as when signing in failed
      | 'unknown', // no clear answer, so it may have arrived
  ) {
    super(message);
  }
}

/** An NRS access point provider: it signs e-invoices and passes them to NRS. */
export abstract class EInvoiceProvider {
  abstract readonly name: string;
  abstract send(payload: object): Promise<EInvoiceReceipt>;
}

/** Development only: says yes to everything. Nothing leaves the machine. */
export class FakeEInvoiceProvider extends EInvoiceProvider {
  readonly name = 'fake';
  readonly sent: object[] = [];
  /** set by a test to make the next tries fail */
  failNext: EInvoiceError[] = [];
  async send(payload: object) {
    const e = this.failNext.shift();
    if (e) throw e;
    this.sent.push(payload);
    const irn = (payload as { irn: string }).irn;
    return { reference: `TEST-${irn}`, qrCode: `TEST ${irn}` };
  }
}

/** Interswitch as access point provider (https://docs.interswitchgroup.com/docs/nrs-e-invoicing). */
export class InterswitchEInvoiceProvider extends EInvoiceProvider {
  readonly name = 'interswitch';
  private readonly base: string;
  private token: { value: string; until: number } | null = null;

  constructor(private readonly env: Env) {
    super();
    this.base = `${env.EINVOICE_BASE_URL!.replace(/\/$/, '')}/Api/SwitchTax`;
  }

  private post(path: string, body: object, token?: string) {
    return fetch(`${this.base}/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  }

  private async signIn(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const res = await this.post('Token', {
      ClientId: this.env.EINVOICE_CLIENT_ID,
      ClientSecret: this.env.EINVOICE_CLIENT_SECRET,
    }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as {
      Token?: string;
      expires_in?: number;
    } | null;
    if (!res?.ok || !body?.Token)
      throw new EInvoiceError('Could not sign in to the access point provider', 'not_sent');
    // a minute early, so it does not run out on the way
    this.token = {
      value: body.Token,
      until: Date.now() + Math.max(0, (body.expires_in ?? 3600) - 60) * 1000,
    };
    return body.Token;
  }

  async send(payload: object): Promise<EInvoiceReceipt> {
    const token = await this.signIn();
    const res = await this.post('postInvoice', payload, token).catch(() => null);
    if (!res) throw new EInvoiceError('The access point provider did not answer', 'unknown');
    const body: any = await res.json().catch(() => null);
    if (res.status === 401) {
      this.token = null;
      throw new EInvoiceError('The access point provider refused our sign-in', 'not_sent');
    }
    if (res.status === 429)
      throw new EInvoiceError('The access point provider is busy', 'not_sent');
    // some refusals come with a success status and the real one inside
    const code = Number(body?.code ?? body?.errorCode ?? res.status);
    if (res.ok && code < 300 && body?.data?.IRN)
      return {
        reference: String(body.data.IRN),
        qrCode: body.data.QRCodeData ? String(body.data.QRCodeData) : null,
      };
    const why =
      body?.error?.details ?? body?.details ?? body?.errorMessage ?? body?.message ?? null;
    if (code >= 400 && code < 500)
      throw new EInvoiceError(String(why ?? `Refused (${code})`).slice(0, 500), 'refused');
    throw new EInvoiceError(`The access point provider had a problem (${res.status})`, 'unknown');
  }
}

/** Chosen by configuration. Null when switched off, and in production when set to 'fake'. */
export const eInvoiceProviderFor = (env: Env): EInvoiceProvider | null => {
  if (env.EINVOICE_PROVIDER === 'interswitch') return new InterswitchEInvoiceProvider(env);
  if (env.EINVOICE_PROVIDER === 'fake' && env.NODE_ENV !== 'production')
    return new FakeEInvoiceProvider();
  return null;
};
