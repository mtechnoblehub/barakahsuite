import { Module } from '@nestjs/common';
import { ReportsModule } from '../reports/reports.module.js';
import { GivingService } from './giving.service.js';
import { LedgerModule } from '../core/ledger/ledger.module.js';
import { FundAccountingController } from './fund-accounting.controller.js';
import { FundAccountingService } from './fund-accounting.service.js';
import { FinancingController } from './financing.controller.js';
import { FinancingService } from './financing.service.js';
import { FoundationController } from './foundation.controller.js';
import { FoundationItemsService } from './foundation-items.service.js';
import { FoundationService } from './foundation.service.js';
import { IslamicController } from './islamic.controller.js';
import { IslamicExtensionsService } from './islamic-extensions.service.js';
import { IslamicService } from './islamic.service.js';
import { PublicAppealsController } from './public-appeals.controller.js';
import { IslamicInstitutionalController } from './institutional.controller.js';
import { IslamicInstitutionalService } from './institutional.service.js';

@Module({
  imports: [LedgerModule, ReportsModule],
  controllers: [
    IslamicController,
    FundAccountingController,
    FinancingController,
    FoundationController,
    PublicAppealsController,
    IslamicInstitutionalController,
  ],
  providers: [
    IslamicService,
    IslamicExtensionsService,
    FoundationService,
    FoundationItemsService,
    GivingService,
    FundAccountingService,
    FinancingService,
    IslamicInstitutionalService,
  ],
  exports: [IslamicService, IslamicExtensionsService],
})
export class IslamicModule {}
