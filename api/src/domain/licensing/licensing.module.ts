import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { LicenseService } from './license.service.js';
import { LicenseOrderService } from './license-order.service.js';
import { SepayWebhookService } from './sepay-webhook.service.js';
import { PaymentTransferAdminService } from './payment-transfer-admin.service.js';

/**
 * Licenses and the plan catalogue (OCT-329), the orders that buy them and the transfers that pay
 * them, with the System Admin's resolution of the ones that don't match (OCT-330).
 */
@Module({
  imports: [PostgresModule],
  providers: [LicenseService, LicenseOrderService, SepayWebhookService, PaymentTransferAdminService],
  exports: [LicenseService, LicenseOrderService, SepayWebhookService, PaymentTransferAdminService],
})
export class LicensingModule {}
