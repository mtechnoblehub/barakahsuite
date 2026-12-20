/** A virtual account as the provider issued it. */
export interface ProviderAccount {
  providerAccountId: string;
  accountNumber: string;
  accountName: string;
  status: 'active' | 'suspended' | 'closed';
}

/** A payment into a virtual account, as the provider reports it. Amounts are in kobo. */
export interface ProviderPayment {
  providerPaymentId: string;
  accountNumber: string;
  payerName: string | null;
  reference: string | null;
  amountKobo: bigint;
  status: 'received' | 'review' | 'reversed';
  receivedAt: Date;
}

/** A webhook delivery whose signature checked out. */
export interface ProviderNotice {
  eventKey: string;
  type: string;
  accountNumber: string | null;
}

export class VirtualAccountProviderError extends Error {
  constructor(
    message: string,
    /** false when asking again will not help (a refused request); true for timeouts, rate limits and 5xx */
    readonly retryable = true,
  ) {
    super(message);
  }
}

/**
 * Where virtual accounts come from. A "connection" is one set of provider credentials: either one shared by every
 * partner bank, or one per bank when each bank is a separate merchant with the provider.
 */
export abstract class VirtualAccountProvider {
  abstract readonly name: string;

  /** The connection used for a partner bank, or null when the server has no credentials for that bank. */
  abstract connectionFor(bankKey: string): string | null;

  /** Every connection, each listed once, for the periodic payment sync. */
  abstract connections(): string[];

  abstract createAccount(
    bankKey: string,
    i: { name: string; reference: string },
  ): Promise<ProviderAccount>;

  /** The most recent payments on a connection, newest first. */
  abstract listPayments(connection: string): Promise<ProviderPayment[]>;

  /** Checks a webhook delivery. Null when it is not genuine (bad signature, too old, unreadable). */
  abstract verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    now: Date,
  ): ProviderNotice | null;
}
