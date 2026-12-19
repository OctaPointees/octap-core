import { type DynamicModule, Module, type Provider } from '@nestjs/common';
import type { WorkerJobSet } from '#config/env.js';
import { DomainModule } from './domain/domain.module.js';
import { InfrastructureModule } from './infra/infrastructure.module.js';
import { SuiModule } from './infra/clients/sui/sui.module.js';
import { ProgramAdminModule } from './infra/clients/sui/program-admin.module.js';
import { BudgetWarningWorker } from './domain/credits/budget-warning.worker.js';
import { PointsExpiringWorker } from './domain/credits/points-expiring.worker.js';
import { ChainSubmitWorker } from './domain/credits/chain-submit.worker.js';
import { ChainSubmitProcessor } from './domain/credits/chain-submit.processor.js';
import { ChainOutcomeReconciler } from './domain/credits/chain-outcome.reconciler.js';
import { WebhookDeliveryWorker } from './domain/webhooks/webhook-delivery.worker.js';
import { WebhookDeliveryProcessor } from './domain/webhooks/webhook-delivery.processor.js';
import { CheckpointIndexerWorker } from './domain/indexer/checkpoint-indexer.worker.js';
import { CheckpointIndexerProcessor } from './domain/indexer/checkpoint-indexer.processor.js';
import { UnrecognisedRefundProcessor } from './domain/indexer/unrecognised-refund.processor.js';
import { UnrecognisedRefundWorker } from './domain/indexer/unrecognised-refund.worker.js';
import { ProgramsService } from './domain/programs/programs.service.js';
import { OrganizationProvisioningWorker } from './domain/organizations/provisioning.worker.js';
import { OrganizationProvisioningProcessor } from './domain/organizations/provisioning.processor.js';
import { BudgetTopUpProcessor } from './domain/organizations/budget-top-up.processor.js';
import { EarnRateChangeProcessor } from './domain/organizations/earn-rate-change.processor.js';
import { EventRetentionWorker } from './domain/events/event-retention.worker.js';
import { RequestLogRetentionWorker } from './domain/developer/request-log-retention.worker.js';
import { OneTimeCodeRetentionWorker } from './domain/otp/one-time-code-retention.worker.js';
import { VerificationEvidenceRetentionWorker } from './domain/identity/verification-evidence-retention.worker.js';
import { OutboundEmailWorker } from './domain/mail/outbound-email.worker.js';
import { IdentityAlertEmailWorker } from './domain/identity/identity-alert-email.worker.js';
import { McpToolCallRetentionWorker } from './domain/mcp-auth/mcp-tool-call-retention.worker.js';
import { EvidenceSealWorker } from './domain/audit/evidence-seal.worker.js';
import { VoucherExpiryWorker } from './domain/rewards/voucher-expiry.worker.js';
import { CampaignCloseWorker } from './domain/rewards/campaign-close.worker.js';
import { LevelCheckSignal } from './domain/membership/level-check.signal.js';
import { MembershipLevelWorker } from './domain/membership/membership-level.worker.js';
import { EvidenceSealProcessor } from './domain/audit/evidence-seal.processor.js';
import { WalrusConsoleModule } from './infra/clients/walrus/walrus-console.module.js';
import { LicenseExpiryWorker } from './domain/licensing/license-expiry.worker.js';
import { OrganizationSuspensionWorker } from './domain/administration/organization-suspension.worker.js';
import { OrganizationClosureWorker } from './domain/administration/organization-closure.worker.js';
import { PaymentTransferWorker } from './domain/licensing/payment-transfer.worker.js';
import { SepayReconcileWorker } from './domain/licensing/sepay-reconcile.worker.js';
import { ExportJobWorker } from './domain/exports/export-job.worker.js';
import { SepayModule } from './infra/clients/sepay/sepay.module.js';
// Register <feature>.worker.ts / <feature>.processor.ts providers here, never in AppModule.
// SuiModule and ProgramAdminModule are imported here only, not in infra/infrastructure.module.ts:
// the internet-facing HTTP process (AppModule) has no reason to ever reach the issuer or program
// admin signer (AWS KMS keys, or raw keys off mainnet; infra/clients/sui/signer.ts). ProgramsService lives here rather than in
// domain/domain.module.ts for the same reason ChainSubmitProcessor does: that module reaches
// AppModule too. WalrusConsoleModule (OCT-77) is here for the same reason: only the worker archives.
// SepayModule (OCT-330) too: only the worker calls SePay's API, to reconcile.
//
// `WORKER_JOBS=org-setup` (OCT-321) loads only organization setup and the other program-admin
// commands, so a deployment can run them in a worker of their own, the only one given the
// program-admin key. That worker still reaches the issuer signer, for its address only: setup sends
// the new program's IssuerCap there.
const ORG_SETUP: Provider[] = [
  OrganizationProvisioningWorker,
  OrganizationProvisioningProcessor,
  BudgetTopUpProcessor,
  EarnRateChangeProcessor,
  ProgramsService,
];

const EVERYTHING_ELSE: Provider[] = [
  BudgetWarningWorker,
  PointsExpiringWorker,
  ChainSubmitWorker,
  ChainSubmitProcessor,
  ChainOutcomeReconciler,
  WebhookDeliveryWorker,
  WebhookDeliveryProcessor,
  EventRetentionWorker,
  CheckpointIndexerWorker,
  CheckpointIndexerProcessor,
  UnrecognisedRefundWorker,
  UnrecognisedRefundProcessor,
  RequestLogRetentionWorker,
  OneTimeCodeRetentionWorker,
  VerificationEvidenceRetentionWorker,
  OutboundEmailWorker,
  IdentityAlertEmailWorker,
  McpToolCallRetentionWorker,
  EvidenceSealWorker,
  VoucherExpiryWorker,
  CampaignCloseWorker,
  MembershipLevelWorker,
  LevelCheckSignal,
  EvidenceSealProcessor,
  LicenseExpiryWorker,
  OrganizationSuspensionWorker,
  OrganizationClosureWorker,
  PaymentTransferWorker,
  SepayReconcileWorker,
  ExportJobWorker,
];

@Module({})
export class WorkerModule {
  static forJobs(jobs: WorkerJobSet = 'all'): DynamicModule {
    return {
      module: WorkerModule,
      imports: [DomainModule, InfrastructureModule, SuiModule, ProgramAdminModule, WalrusConsoleModule, SepayModule],
      providers: jobs === 'org-setup' ? ORG_SETUP : [...ORG_SETUP, ...EVERYTHING_ELSE],
    };
  }
}
