import { Module } from '@nestjs/common';
import { AccountingModule } from '../accounting/accounting.module.js';
import { LedgerModule } from '../core/ledger/ledger.module.js';
import { type Env, ENV } from '../config/env.js';
import { FakeVirtualAccountProvider } from './fake.provider.js';
import { MtechProvider } from './mtech.provider.js';
import { VirtualAccountProvider } from './provider.js';
import {
  DevVirtualAccountController,
  VirtualAccountsController,
  VirtualAccountWebhooksController,
} from './virtual-accounts.controller.js';
import { VirtualAccountJobs } from './virtual-accounts.jobs.js';
import { VirtualAccountsService } from './virtual-accounts.service.js';

/** Chosen by configuration. Null (no provider) when switched off, and in production when set to 'fake'. */
export const virtualAccountProviderFor = (env: Env): VirtualAccountProvider | null => {
  if (env.VIRTUAL_ACCOUNT_PROVIDER === 'mtech') return new MtechProvider(env);
  if (env.VIRTUAL_ACCOUNT_PROVIDER === 'fake' && env.NODE_ENV !== 'production')
    return new FakeVirtualAccountProvider();
  return null;
};

@Module({
  imports: [LedgerModule, AccountingModule],
  controllers: [
    VirtualAccountsController,
    VirtualAccountWebhooksController,
    DevVirtualAccountController,
  ],
  providers: [
    VirtualAccountsService,
    VirtualAccountJobs,
    { provide: VirtualAccountProvider, useFactory: virtualAccountProviderFor, inject: [ENV] },
  ],
  exports: [VirtualAccountsService, VirtualAccountJobs],
})
export class VirtualAccountsModule {}
