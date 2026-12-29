import { Module } from '@nestjs/common';
import { ExportService } from './export.service.js';
import { ReportsController } from './reports.controller.js';
import { StatementsService } from './statements.service.js';
import { ReportOutput, ReportsService } from './reports.service.js';

@Module({
  controllers: [ReportsController],
  providers: [ReportsService, StatementsService, ExportService, ReportOutput],
  exports: [ReportsService, StatementsService, ExportService, ReportOutput],
})
export class ReportsModule {}
