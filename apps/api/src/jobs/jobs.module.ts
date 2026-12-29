import { VendorModule } from '../vendor/vendor.module.js';
import { Module } from '@nestjs/common';
import { AccountingModule } from '../accounting/accounting.module.js';
import { AmanahModule } from '../amanah/amanah.module.js';
import { BillingModule } from '../billing/billing.module.js';
import { HrModule } from '../hr/hr.module.js';
import { PrivacyModule } from '../privacy/privacy.module.js';
import { VirtualAccountsModule } from '../virtual-accounts/virtual-accounts.module.js';
import { PartnersModule } from '../partners/partners.module.js';
import { JobsController } from './jobs.controller.js';

@Module({
  imports: [
    AccountingModule,
    AmanahModule,
    BillingModule,
    HrModule,
    PrivacyModule,
    VendorModule,
    VirtualAccountsModule,
    PartnersModule,
  ],
  controllers: [JobsController],
})
export class JobsModule {}
