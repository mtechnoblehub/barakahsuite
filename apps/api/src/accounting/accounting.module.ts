import { Module } from '@nestjs/common';
import { LedgerModule } from '../core/ledger/ledger.module.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { ReportsModule } from '../reports/reports.module.js';
import { AccountingController } from './accounting.controller.js';
import { AccountingExtrasController } from './accounting-extras.controller.js';
import { AccountingExtrasService } from './accounting-extras.service.js';
import { PurchasesController } from './purchases.controller.js';
import { PurchasesService } from './purchases.service.js';
import { RequisitionsService } from './requisitions.service.js';
import { StockService } from './stock.service.js';
import { ChartController } from './chart.controller.js';
import { ChartMoveService } from './chart-move.service.js';
import { ChartService } from './chart.service.js';
import { ExpensesController } from './expenses.controller.js';
import { ExpensesService } from './expenses.service.js';
import { FulfilmentController } from './fulfilment.controller.js';
import { InventoryWaybillsController } from './inventory-waybills.controller.js';
import { QuickSaleService } from './quick-sale.service.js';
import { WaybillsService } from './waybills.service.js';
import { DocumentsController, PublicDocumentsController } from './documents.controller.js';
import { DocumentsService } from './documents.service.js';
import { BankingController } from './banking.controller.js';
import { BankingService } from './banking.service.js';
import { ContactsService } from './contacts.service.js';
import { ItemsService } from './items.service.js';
import { BillingModule } from '../billing/billing.module.js';
import { InvoicePaymentsService } from './invoice-payments.service.js';
import {
  InvoicePaymentsController,
  PublicInvoicePaymentsController,
} from './invoice-payments.controller.js';
import { ImportsController } from './imports.controller.js';
import { ImportsService } from './imports.service.js';
import { CloseController } from './close.controller.js';
import { ControlChecksService } from './control-checks.service.js';
import { JournalTemplateJobs } from './journal-templates.jobs.js';
import { JournalTemplatesService } from './journal-templates.service.js';
import { EntryReviewService } from './entry-review.service.js';
import { OldGapsService } from './old-gaps.service.js';
import { PeriodsService } from './periods.service.js';
import { JournalsService } from './journals.service.js';
import { SalesService } from './sales.service.js';
import { MoneyController } from './money.controller.js';
import { OwnerMoneyService } from './owner-money.service.js';
import { RefundsService } from './refunds.service.js';
import { SettlementsService } from './settlements.service.js';
import { TaxPaymentsService } from './tax-payments.service.js';
import { AdjustmentsController } from './adjustments.controller.js';
import { AdjustmentsService } from './adjustments.service.js';
import { LandedCostsService } from './landed-costs.service.js';
import { RecurringDocumentsService } from './recurring-documents.service.js';
import { TillService } from './till.service.js';
import { CommissionService } from './commission.service.js';
import { CooperativeController } from './cooperative.controller.js';
import { CooperativeService } from './cooperative.service.js';
import { MarketplacesService } from './marketplaces.service.js';
import { SellingController } from './selling.controller.js';

import { PaymentMethodsController } from './payment-methods.controller.js';
import { PaymentMethodsService } from './payment-methods.service.js';
import { CurrenciesController } from './currencies.controller.js';
import { CurrenciesService } from './currencies.service.js';
import { RevaluationService } from './revaluation.service.js';
import { MemorandumController } from './memorandum.controller.js';
import { MemorandumService } from './memorandum.service.js';
import { PettyCashController } from './petty-cash.controller.js';
import { PettyCashService } from './petty-cash.service.js';
import { SchedulesController } from './schedules.controller.js';
import { SchedulesService } from './schedules.service.js';
import { TaxComplianceController } from './tax-compliance.controller.js';
import { TaxComplianceService } from './tax-compliance.service.js';
import { TreasuryExtrasController } from './treasury-extras.controller.js';
import { TreasuryExtrasService } from './treasury-extras.service.js';
import { ManagementAccountingController } from './management-accounting.controller.js';
import { ManagementAccountingService } from './management-accounting.service.js';
import { V2ExtrasController } from './v2-extras.controller.js';
import { V2ExtrasService } from './v2-extras.service.js';
import { RefinementsController } from './refinements.controller.js';
import { RefinementsService } from './refinements.service.js';
import { AssetsModule } from '../assets/assets.module.js';
import { PostingRequestsController } from './posting-requests.controller.js';
import { PostingRequestsService } from './posting-requests.service.js';
import { ENV } from '../config/env.js';
import { EInvoiceProvider, eInvoiceProviderFor } from './e-invoice.provider.js';
import { EInvoiceJobs, EInvoicesService } from './e-invoices.service.js';
import { PostingExceptionsController } from './posting-exceptions.controller.js';
import { PostingExceptionsService } from './posting-exceptions.service.js';
import { LeaseTermsService } from './lease-terms.service.js';
import { CreditLossService } from './credit-loss.service.js';
import { SecurityDepositsService } from './security-deposits.service.js';
import { TaxCalendarService } from './tax-calendar.service.js';
import { CashForecastService } from './cash-forecast.service.js';
import { ReportingController } from './reporting.controller.js';
import { ReportingRecordsService } from './reporting-records.service.js';
@Module({
  imports: [LedgerModule, ReportsModule, BillingModule, InventoryModule, AssetsModule],
  controllers: [
    PaymentMethodsController,
    CurrenciesController,
    AccountingController,
    ImportsController,
    PurchasesController,
    ExpensesController,
    ChartController,
    FulfilmentController,
    InventoryWaybillsController,
    BankingController,
    DocumentsController,
    PublicDocumentsController,
    InvoicePaymentsController,
    PublicInvoicePaymentsController,
    AccountingExtrasController,
    MoneyController,
    AdjustmentsController,
    SellingController,
    CooperativeController,
    CloseController,
    MemorandumController,
    PettyCashController,
    SchedulesController,
    TaxComplianceController,
    TreasuryExtrasController,
    ManagementAccountingController,
    V2ExtrasController,
    RefinementsController,
    ReportingController,
    PostingRequestsController,
    PostingExceptionsController,
  ],
  providers: [
    PaymentMethodsService,
    CurrenciesService,
    ContactsService,
    ItemsService,
    InvoicePaymentsService,
    SalesService,
    PurchasesService,
    RequisitionsService,
    ExpensesService,
    ChartMoveService,
    ChartService,
    StockService,
    QuickSaleService,
    WaybillsService,
    BankingService,
    DocumentsService,
    JournalsService,
    ImportsService,
    AccountingExtrasService,
    RefundsService,
    SettlementsService,
    TaxPaymentsService,
    OwnerMoneyService,
    AdjustmentsService,
    LandedCostsService,
    RecurringDocumentsService,
    TillService,
    RevaluationService,
    CommissionService,
    CooperativeService,
    MarketplacesService,
    ControlChecksService,
    EntryReviewService,
    MemorandumService,
    PettyCashService,
    SchedulesService,
    TaxComplianceService,
    EInvoicesService,
    EInvoiceJobs,
    { provide: EInvoiceProvider, useFactory: eInvoiceProviderFor, inject: [ENV] },
    TreasuryExtrasService,
    ManagementAccountingService,
    V2ExtrasService,
    RefinementsService,
    PostingRequestsService,
    PostingExceptionsService,
    TaxCalendarService,
    CashForecastService,
    ReportingRecordsService,
    CreditLossService,
    LeaseTermsService,
    SecurityDepositsService,
    OldGapsService,
    PeriodsService,
    JournalTemplatesService,
    JournalTemplateJobs,
  ],
  exports: [
    PaymentMethodsService,
    CurrenciesService,
    ContactsService,
    SalesService,
    PurchasesService,
    RequisitionsService,
    BankingService,
    JournalsService,
    StockService,
    JournalTemplateJobs,
    PostingExceptionsService,
    PostingRequestsService,
    TaxCalendarService,
    EInvoicesService,
    EInvoiceJobs,
  ],
})
export class AccountingModule {}
