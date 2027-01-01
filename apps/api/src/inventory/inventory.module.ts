import { Module } from '@nestjs/common';
import { LedgerModule } from '../core/ledger/ledger.module.js';
import { ReportsModule } from '../reports/reports.module.js';
import { InventoryController } from './inventory.controller.js';
import { InventoryReportsService } from './inventory-reports.service.js';
import { StockValueService } from './stock-value.service.js';
import { InventoryService } from './inventory.service.js';

@Module({
  imports: [LedgerModule, ReportsModule],
  controllers: [InventoryController],
  providers: [InventoryService, StockValueService, InventoryReportsService],
  exports: [InventoryService, InventoryReportsService],
})
export class InventoryModule {}
