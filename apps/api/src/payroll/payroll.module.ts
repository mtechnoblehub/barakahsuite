import { Module } from '@nestjs/common';
import { AccountingModule } from '../accounting/accounting.module.js';
import { LedgerModule } from '../core/ledger/ledger.module.js';
import { ReportsModule } from '../reports/reports.module.js';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { PayrollController } from './payroll.controller.js';
import { EmployeeBenefitsService } from './employee-benefits.service.js';
import { PayrollReportsService } from './payroll-reports.service.js';
import { PayrollService } from './payroll.service.js';

@Module({
  imports: [AccountingModule, LedgerModule, ReportsModule, WorkflowModule],
  controllers: [PayrollController],
  providers: [PayrollService, EmployeeBenefitsService, PayrollReportsService],
  exports: [PayrollService],
})
export class PayrollModule {}
