import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { VendorController } from './vendor.controller.js';
import { VendorBillingService } from './vendor-billing.service.js';
import { VendorService } from './vendor.service.js';

@Module({
  imports: [NotificationsModule, BillingModule],
  controllers: [VendorController],
  providers: [VendorService, VendorBillingService],
  exports: [VendorService, VendorBillingService],
})
export class VendorModule {}
