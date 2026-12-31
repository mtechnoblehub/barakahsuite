import { FoundationListingService } from './foundation-listing.service.js';
import { Inject, Module, OnModuleInit, forwardRef } from '@nestjs/common';
import { AmanahModule } from '../../amanah/amanah.module.js';
import { AttachmentsModule } from '../../attachments/attachments.module.js';
import { AuthModule } from '../../auth/auth.module.js';
import { BillingModule } from '../../billing/billing.module.js';
import { BillingService } from '../../billing/billing.service.js';
import { FundingModule } from '../../funding/funding.module.js';
import { NotificationsModule } from '../../notifications/notifications.module.js';
import { OrgModule } from '../../org/org.module.js';
import { CompanyDeletionJobs } from './company-deletion.jobs.js';
import { CompanyOperations } from './company-operations.js';
import { FinancierScopeService } from './financier-scope.service.js';
import {
  PlatformActionsController,
  PlatformApprovalsController,
} from './platform-actions.controller.js';
import { PlatformActionsService } from './platform-actions.service.js';
import { PlatformApprovalsService } from './platform-approvals.service.js';
import { PlatformAuthService } from './platform-auth.service.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDirectoryService } from './platform-directory.service.js';
import { PlatformDbService } from './platform-db.service.js';
import { PlatformFundingController } from './platform-funding.controller.js';
import { PlatformFundingService } from './platform-funding.service.js';
import { PlatformInvestmentsController } from './platform-investments.controller.js';
import { PlatformInvestmentsService } from './platform-investments.service.js';
import { PlatformKycVendorController } from './platform-kyc-vendor.controller.js';
import { PlatformOpsController } from './platform-ops.controller.js';
import { PlatformOpsService } from './platform-ops.service.js';
import { PlatformParityController } from './platform-parity.controller.js';
import { PlatformParityService } from './platform-parity.service.js';
import { PlatformMonitoringController } from './platform-monitoring.controller.js';
import { PlatformMonitoringService } from './platform-monitoring.service.js';
import { PlatformAnalyticsService } from './platform-analytics.service.js';
import { PlatformOverviewService } from './platform-overview.service.js';
import { PlatformPlansController } from './platform-plans.controller.js';
import { PlatformPlansService } from './platform-plans.service.js';
import { PlatformTokenService } from './platform-token.service.js';
import { PlatformBulkController } from './platform-bulk.controller.js';
import { PlatformBulkService } from './platform-bulk.service.js';
import { PlatformCompaniesController } from './platform-companies.controller.js';
import { PlatformCompaniesService } from './platform-companies.service.js';
import { PlatformController } from './platform.controller.js';
import { FundingTermsController } from './funding-terms.controller.js';
import { PlatformVirtualAccountsController } from './platform-virtual-accounts.controller.js';
import { PlatformPinnedAnnouncementsController } from './platform-pinned-announcements.controller.js';
import { PlatformPromotionsController } from './platform-promotions.controller.js';
import { PlatformFreeTimeController } from './platform-free-time.controller.js';
import { VirtualAccountsModule } from '../../virtual-accounts/virtual-accounts.module.js';
import { FundingTermsService } from './funding-terms.service.js';
import { PlatformUnverifiedController } from './platform-unverified.controller.js';
import { PlatformUnverifiedService } from './platform-unverified.service.js';
import { PlatformGuard } from './platform.guard.js';
import { PlatformStaffPerformanceController } from './platform-staff-performance.controller.js';
import { PlatformStaffPerformanceService } from './platform-staff-performance.service.js';
import { PlatformSalesCrmController } from './platform-sales-crm.controller.js';
import { PlatformSalesCrmService } from './platform-sales-crm.service.js';
import { PublicBlogController } from '../public-blog.controller.js';
import { AdminBlogController } from './platform-blog.controller.js';
import { PlatformBlogService } from './platform-blog.service.js';

@Module({
  imports: [
    VirtualAccountsModule,
    AmanahModule,
    AttachmentsModule,
    AuthModule,
    BillingModule,
    forwardRef(() => FundingModule),
    NotificationsModule,
    OrgModule,
  ],
  controllers: [
    PlatformMonitoringController,
    PlatformController,
    PlatformCompaniesController,
    PlatformActionsController,
    PlatformApprovalsController,
    PlatformBulkController,
    PlatformKycVendorController,
    PlatformPlansController,
    PlatformFundingController,
    PlatformInvestmentsController,
    PlatformOpsController,
    PlatformParityController,
    PlatformStaffPerformanceController,
    PlatformSalesCrmController,
    PublicBlogController,
    AdminBlogController,
    FundingTermsController,
    PlatformVirtualAccountsController,
    PlatformPinnedAnnouncementsController,
    PlatformPromotionsController,
    PlatformFreeTimeController,
    PlatformUnverifiedController,
  ],
  providers: [
    PlatformDbService,
    PlatformAuditService,
    PlatformDirectoryService,
    PlatformCompaniesService,
    FinancierScopeService,
    CompanyOperations,
    CompanyDeletionJobs,
    PlatformActionsService,
    PlatformApprovalsService,
    PlatformBulkService,
    PlatformOverviewService,
    PlatformMonitoringService,
    PlatformAnalyticsService,
    PlatformPlansService,
    PlatformTokenService,
    PlatformAuthService,
    PlatformGuard,
    PlatformFundingService,
    PlatformInvestmentsService,
    PlatformOpsService,
    PlatformParityService,
    PlatformStaffPerformanceService,
    PlatformSalesCrmService,
    PlatformBlogService,
    FundingTermsService,
    FoundationListingService,
    PlatformUnverifiedService,
  ],
  exports: [
    PlatformDbService,
    PlatformAuditService,
    PlatformGuard,
    PlatformTokenService,
    PlatformAuthService,
  ],
})
export class PlatformModule implements OnModuleInit {
  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(PlatformStaffPerformanceService)
    private readonly staffPerf: PlatformStaffPerformanceService,
  ) {}

  onModuleInit(): void {
    this.billing.registerPaymentListener((ev) => this.staffPerf.accrueFromPayment(ev));
    this.billing.registerRefundListener((ev) => this.staffPerf.reverseRefunded(ev.paymentId));
  }
}
