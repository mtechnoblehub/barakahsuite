import { createHash } from 'node:crypto';
import {
  type ProviderAccount,
  type ProviderPayment,
  VirtualAccountProvider,
  VirtualAccountProviderError,
} from './provider.js';

/**
 * Development only: issues a made-up account number for every bank, and holds the payments simulated with
 * POST /dev/virtual-account/simulate-payment. Nothing leaves the machine.
 */
export class FakeVirtualAccountProvider extends VirtualAccountProvider {
  readonly name = 'fake';
  readonly payments: ProviderPayment[] = [];
  /** set by a test to make the next createAccount call fail */
  failNext: VirtualAccountProviderError | null = null;

  connectionFor(_bankKey: string): string | null {
    return 'fake';
  }

  connections(): string[] {
    return ['fake'];
  }

  async createAccount(
    bankKey: string,
    i: { name: string; reference: string },
  ): Promise<ProviderAccount> {
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    const digits = BigInt(
      `0x${createHash('sha256').update(`${bankKey}:${i.reference}`).digest('hex').slice(0, 15)}`,
    )
      .toString()
      .padStart(10, '0')
      .slice(-9);
    return {
      providerAccountId: `fake_${i.reference}`,
      accountNumber: `9${digits}`,
      accountName: i.name,
      status: 'active',
    };
  }

  async listPayments(_connection: string): Promise<ProviderPayment[]> {
    return [...this.payments].reverse().slice(0, 50);
  }

  verifyWebhook() {
    return null; // the fake has no webhooks: simulated payments are recorded directly
  }
}
