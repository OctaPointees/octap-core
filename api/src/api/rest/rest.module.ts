import {
  ConsoleOnboardingController,
  PlatformOnboardingController,
  PlatformAccountLimitsController,
  PlatformIdentityAccessController,
  PlatformVerificationsController,
} from './console-onboarding.controller.js';
import {
  ConsoleFounderChangeController,
  PlatformFounderChangeDocumentsController,
} from './console-founder-change.controller.js';
import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { LicenseRefusalInterceptor } from './license-refusal.interceptor.js';
import { McpToolCallInterceptor } from './mcp-tool-call.interceptor.js';
import { ConsoleMcpToolCallsController } from './console-mcp-tool-calls.controller.js';
import { ConsoleMcpSettingsController } from './console-mcp-settings.controller.js';
import { ConsoleAssistantUsageController } from './console-assistant-usage.controller.js';
import { ConsoleAssistantChatsController } from './console-assistant-chats.controller.js';
import { DomainModule } from '#domain/domain.module.js';
import { AuthModule } from '#infra/auth/auth.module.js';
import { ObservabilityModule } from '#observability/observability.module.js';
import { CreditsController } from './credits.controller.js';
import { RewardsController } from './rewards.controller.js';
import { EventsController, WebhooksController } from './webhooks.controller.js';
import { CustomerPhoneController, CustomerVerificationController, IdentityController } from './identity.controller.js';
import { SignerController } from './signer.controller.js';
import { ConsoleIdentityController } from './console-identity.controller.js';
import {
  ConsoleOrganizationsController,
  PlatformOrganizationRequestsController,
  PlatformOrganizationOwnersController,
} from './console-organizations.controller.js';
import { ConsoleAccessGuard } from './console-access.guard.js';
import {
  ConsoleMcpConfirmationsController,
  ConsoleMcpConnectionsController,
  ConsoleMcpTokenController,
  McpOAuthController,
} from './mcp-oauth.controller.js';
import { MembersApiController, MembersController } from './members.controller.js';
import { ConsoleMembershipController, MembershipController, MyMembershipController } from './membership.controller.js';
import { ConsoleRewardsController } from './console-rewards.controller.js';
import { ConsoleVoucherBatchesController } from './console-voucher-batches.controller.js';
import { ConsoleCampaignsController } from './console-campaigns.controller.js';
import { VoucherBatchesController } from './voucher-batches.controller.js';
import { CampaignsController } from './campaigns.controller.js';
import { ConsoleRefundPolicyController } from './console-refund-policy.controller.js';
import { ConsoleWebhooksController } from './console-webhooks.controller.js';
import { ConsoleEventsController } from './console-events.controller.js';
import { ConsoleApiCredentialsController } from './console-api-credentials.controller.js';
import { ConsoleSandboxController } from './console-sandbox.controller.js';
import {
  ConsoleChangeRequestsController,
  ConsoleClosureController,
  PlatformChangeRequestsController,
} from './administration.controller.js';
import { ConsoleEmailCodeController } from './console-email-code.controller.js';
import {
  ConsoleOrganizationSlugsController,
  OrganizationResolutionController,
  PlatformOrganizationsController,
} from './organizations.controller.js';
import { ConsoleIssuanceBudgetController, PlatformIssuanceBudgetController } from './issuance-budget.controller.js';
import { HealthController, PlatformHealthController } from './health.controller.js';
import { PublicReceiptsController } from './public-receipts.controller.js';
import { MemberPortalController, MemberPortalSignInController } from './member-portal.controller.js';
import { ConsoleLedgerController, PlatformLedgerController } from './console-ledger.controller.js';
import { ConsoleAuditLogController } from './console-audit-log.controller.js';
import { ConsoleEvidenceController } from './console-evidence.controller.js';
import { ConsoleAssistantController } from './console-assistant.controller.js';
import { ConsoleRequestLogsController } from './console-request-logs.controller.js';
import { ConsoleTraceController, PlatformTraceController } from './console-trace.controller.js';
import {
  ConsoleLicenseController,
  ConsoleLicenseOrdersController,
  ConsoleLicensePlansController,
  PublicLicensePlansController,
  LicenseController,
  PlatformLicensePlansController,
  PlatformLicensesController,
  PlatformLicenseOrdersController,
  PlatformOrganizationLicenseController,
} from './licenses.controller.js';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { PlatformPaymentTransfersController } from './platform-payment-transfers.controller.js';
import { PlatformObservabilityController } from './platform-observability.controller.js';
import { PlatformMembersController } from './platform-members.controller.js';
import { PlatformPeopleController } from './platform-people.controller.js';
import { ConsoleDisputesController, PlatformDisputesController } from './console-disputes.controller.js';
import { PlatformApiCredentialsController } from './platform-api-credentials.controller.js';
import { PlatformTestMessagesController } from './platform-test-messages.controller.js';
import {
  ConsoleNotificationsController,
  PlatformAnnouncementsController,
  PlatformNotificationsController,
} from './notifications.controller.js';
import { ConsoleAnalyticsController } from './console-analytics.controller.js';
import { ConsoleExportsController, PublicExportsController } from './console-exports.controller.js';
import { ConsoleExportJobsController, PublicExportJobsController } from './export-jobs.controller.js';
import { EvidenceDriveController } from './evidence-drive.controller.js';
import { SepayWebhookController } from './sepay-webhook.controller.js';
@Module({
  imports: [DomainModule, AuthModule, ObservabilityModule, PostgresModule],
  providers: [
    ConsoleAccessGuard,
    { provide: APP_INTERCEPTOR, useClass: McpToolCallInterceptor },
    { provide: APP_INTERCEPTOR, useClass: LicenseRefusalInterceptor },
  ],
  controllers: [
    SignerController,
    HealthController,
    PlatformHealthController,
    PublicReceiptsController,
    MemberPortalSignInController,
    MemberPortalController,
    McpOAuthController,
    ConsoleMcpTokenController,
    ConsoleMcpConfirmationsController,
    ConsoleMcpConnectionsController,
    ConsoleAssistantController,
    ConsoleLicenseController,
    ConsoleLicenseOrdersController,
    SepayWebhookController,
    ConsoleLicensePlansController,
    PublicLicensePlansController,
    LicenseController,
    PlatformLicensePlansController,
    PlatformLicensesController,
    PlatformLicenseOrdersController,
    PlatformOrganizationLicenseController,
    PlatformPaymentTransfersController,
    PlatformOrganizationsController,
    OrganizationResolutionController,
    ConsoleOrganizationSlugsController,
    ConsoleIssuanceBudgetController,
    PlatformIssuanceBudgetController,
    ConsoleChangeRequestsController,
    ConsoleClosureController,
    ConsoleEmailCodeController,
    PlatformChangeRequestsController,
    MembersController,
    MembersApiController,
    ConsoleMembershipController,
    MyMembershipController,
    MembershipController,
    ConsoleLedgerController,
    PlatformLedgerController,
    ConsoleAuditLogController,
    ConsoleMcpToolCallsController,
    ConsoleMcpSettingsController,
    ConsoleAssistantUsageController,
    ConsoleAssistantChatsController,
    ConsoleEvidenceController,
    ConsoleRewardsController,
    ConsoleVoucherBatchesController,
    ConsoleCampaignsController,
    ConsoleRefundPolicyController,
    ConsoleWebhooksController,
    ConsoleEventsController,
    ConsoleApiCredentialsController,
    ConsoleSandboxController,
    ConsoleRequestLogsController,
    ConsoleTraceController,
    PlatformTraceController,
    PlatformObservabilityController,
    PlatformMembersController,
    PlatformPeopleController,
    PlatformApiCredentialsController,
    ConsoleDisputesController,
    PlatformDisputesController,
    PlatformTestMessagesController,
    ConsoleNotificationsController,
    PlatformNotificationsController,
    PlatformAnnouncementsController,
    ConsoleAnalyticsController,
    ConsoleExportsController,
    PublicExportsController,
    ConsoleExportJobsController,
    PublicExportJobsController,
    EvidenceDriveController,
    CreditsController,
    RewardsController,
    VoucherBatchesController,
    CampaignsController,
    WebhooksController,
    EventsController,
    IdentityController,
    CustomerVerificationController,
    CustomerPhoneController,
    ConsoleIdentityController,
    ConsoleOrganizationsController,
    PlatformOrganizationRequestsController,
    ConsoleOnboardingController,
    PlatformVerificationsController,
    ConsoleFounderChangeController,
    PlatformFounderChangeDocumentsController,
    PlatformOnboardingController,
    PlatformAccountLimitsController,
    PlatformIdentityAccessController,
    PlatformOrganizationOwnersController,
  ],
})
export class RestModule {}
