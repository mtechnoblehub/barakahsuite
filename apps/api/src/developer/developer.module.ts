import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AccountingModule } from '../accounting/accounting.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { ReportsModule } from '../reports/reports.module.js';
import { ApiDocsController } from './api-docs.controller.js';
import { DeveloperController } from './developer.controller.js';
import { DeveloperService } from './developer.service.js';
import { LedgerApiController } from './ledger-api.controller.js';
import { PublicApiController } from './public-api.controller.js';

/** The public API and the settings for API keys and webhooks (FEAT-05). */
@Module({
  imports: [AccessModule, AccountingModule, AuditModule, ReportsModule],
  controllers: [DeveloperController, PublicApiController, LedgerApiController, ApiDocsController],
  providers: [DeveloperService],
})
export class DeveloperModule {}
