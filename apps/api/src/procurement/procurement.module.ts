import { Module } from '@nestjs/common';
import { AccountingModule } from '../accounting/accounting.module.js';
import { LedgerModule } from '../core/ledger/ledger.module.js';
import { ProcurementController } from './procurement.controller.js';
import { ProcurementService } from './procurement.service.js';

@Module({
  imports: [LedgerModule, AccountingModule],
  controllers: [ProcurementController],
  providers: [ProcurementService],
  exports: [ProcurementService],
})
export class ProcurementModule {}
