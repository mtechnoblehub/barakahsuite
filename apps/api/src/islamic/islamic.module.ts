import { Module } from '@nestjs/common';
import { LedgerModule } from '../core/ledger/ledger.module.js';
import { FundAccountingController } from './fund-accounting.controller.js';
import { FundAccountingService } from './fund-accounting.service.js';
import { FoundationController } from './foundation.controller.js';
import { FoundationItemsService } from './foundation-items.service.js';
import { FoundationService } from './foundation.service.js';
import { IslamicController } from './islamic.controller.js';
import { IslamicExtensionsService } from './islamic-extensions.service.js';
import { IslamicService } from './islamic.service.js';
import { PublicAppealsController } from './public-appeals.controller.js';

@Module({
  imports: [LedgerModule],
  controllers: [
    IslamicController,
    FundAccountingController,
    FoundationController,
    PublicAppealsController,
  ],
  providers: [
    IslamicService,
    IslamicExtensionsService,
    FoundationService,
    FoundationItemsService,
    FundAccountingService,
  ],
  exports: [IslamicService, IslamicExtensionsService],
})
export class IslamicModule {}
