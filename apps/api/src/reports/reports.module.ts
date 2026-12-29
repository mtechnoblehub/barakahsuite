import { Module } from '@nestjs/common';
import { ExportService } from './export.service.js';
import { GroupsController } from './groups.controller.js';
import { GroupsService } from './groups.service.js';
import { ReportsController } from './reports.controller.js';
import { StatementsService } from './statements.service.js';
import { ReportOutput, ReportsService } from './reports.service.js';

@Module({
  controllers: [ReportsController, GroupsController],
  providers: [ReportsService, GroupsService, StatementsService, ExportService, ReportOutput],
  exports: [ReportsService, StatementsService, ExportService, ReportOutput],
})
export class ReportsModule {}
