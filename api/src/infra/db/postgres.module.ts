import { Module } from '@nestjs/common';
import { drizzleProvider, postgresClientProvider, DRIZZLE_DB, POSTGRES_CLIENT } from './postgres.provider.js';
import { CreditsRepository } from './repositories/credits.repository.js';
import { RewardsRepository } from './repositories/rewards.repository.js';
import { OperationsRepository } from './repositories/operations.repository.js';
import { ApiCredentialsRepository } from './repositories/api-credentials.repository.js';
import { WebhooksRepository } from './repositories/webhooks.repository.js';
import { IdentityRepository } from './repositories/identity.repository.js';
import { IndexerRepository } from './repositories/indexer.repository.js';
import { UnrecognisedActivityRepository } from './repositories/unrecognised-activity.repository.js';
import { ProgramsRepository } from './repositories/programs.repository.js';
import { CampaignsRepository } from './repositories/campaigns.repository.js';
import { VoucherRefundPoliciesRepository } from './repositories/voucher-refund-policies.repository.js';
import { ConsoleUsersRepository } from './repositories/console-users.repository.js';
import { ConsoleOperatorRepository } from './repositories/console-operator.repository.js';
import { ConsoleOrganizationsRepository } from './repositories/console-organizations.repository.js';
import { ConsoleOnboardingRepository } from './repositories/console-onboarding.repository.js';
import { OrganizationVerificationsRepository } from './repositories/organization-verifications.repository.js';
import { FounderChangeRepository } from './repositories/founder-change.repository.js';
import { OnboardingEventsRepository } from './repositories/onboarding-events.repository.js';
import { AccountLimitsRepository } from './repositories/account-limits.repository.js';
import { IdentityAlertsRepository } from './repositories/identity-alerts.repository.js';
import { IdentityFileStore, S3IdentityFileStore } from '../clients/identity-files/identity-file-store.js';
import { CampaignImageStore, S3CampaignImageStore } from '../clients/campaign-images/campaign-image-store.js';
import { OrganizationIdentityCipher } from './organization-identity.cipher.js';

import { MembersRepository } from './repositories/members.repository.js';
import { MembershipRepository } from './repositories/membership.repository.js';

import { GovernanceRepository } from './repositories/governance.repository.js';
import { OrganizationsRepository } from './repositories/organizations.repository.js';
import { OperationalHealthRepository } from './repositories/operational-health.repository.js';
import { SandboxRepository } from './repositories/sandbox.repository.js';
import { AuditRepository } from './repositories/audit.repository.js';
import { McpToolCallsRepository } from './repositories/mcp-tool-calls.repository.js';
import { AssistantUsageRepository } from './repositories/assistant-usage.repository.js';
import { AssistantChatsRepository } from './repositories/assistant-chats.repository.js';
import { OrganizationEventsRepository } from './repositories/events.repository.js';
import { RequestLogsRepository } from './repositories/request-logs.repository.js';
import { LicensesRepository } from './repositories/licenses.repository.js';
import { OrganizationSuspensionsRepository } from './repositories/organization-suspensions.repository.js';
import { OrganizationClosuresRepository } from './repositories/organization-closures.repository.js';
import { NotificationsRepository } from './repositories/notifications.repository.js';
import { OrganizationSlugsRepository } from './repositories/organization-slugs.repository.js';
import { AnnouncementsRepository } from './repositories/announcements.repository.js';
import { LicenseOrdersRepository } from './repositories/license-orders.repository.js';
import { PaymentTransfersRepository } from './repositories/payment-transfers.repository.js';
import { EvidenceRepository } from './repositories/evidence.repository.js';
import { EvidenceDriveRepository } from './repositories/evidence-drive.repository.js';
import { LedgerRecordsRepository } from './repositories/ledger-records.repository.js';
import { VoucherCopiesRepository } from './repositories/voucher-copies.repository.js';
import { TraceRepository } from './repositories/trace.repository.js';
import { ProgramAnalyticsRepository } from './repositories/program-analytics.repository.js';
import { BudgetAlertsRepository } from './repositories/budget-alerts.repository.js';
import { PointsExpiryRepository } from './repositories/points-expiry.repository.js';
import { ExportsRepository } from './repositories/exports.repository.js';
import { ExportJobsRepository } from './repositories/export-jobs.repository.js';
import { MemberInsightsRepository } from './repositories/member-insights.repository.js';
import { OneTimeCodesRepository } from './repositories/one-time-codes.repository.js';
import { OutboundEmailsRepository } from './repositories/outbound-emails.repository.js';
import { PublicReceiptsRepository } from './repositories/public-receipts.repository.js';
import { MemberPortalRepository } from './repositories/member-portal.repository.js';
const repositories = [
  OrganizationsRepository,
  GovernanceRepository,
  MembersRepository,
  MembershipRepository,
  ConsoleOperatorRepository,
  ConsoleOrganizationsRepository,
  ConsoleOnboardingRepository,
  OrganizationVerificationsRepository,
  FounderChangeRepository,
  OnboardingEventsRepository,
  AccountLimitsRepository,
  IdentityAlertsRepository,
  ConsoleUsersRepository,
  VoucherRefundPoliciesRepository,
  CreditsRepository,
  RewardsRepository,
  OperationsRepository,
  ApiCredentialsRepository,
  WebhooksRepository,
  IdentityRepository,
  IndexerRepository,
  UnrecognisedActivityRepository,
  ProgramsRepository,
  CampaignsRepository,
  OperationalHealthRepository,
  OrganizationEventsRepository,
  RequestLogsRepository,
  SandboxRepository,
  LicensesRepository,
  OrganizationSuspensionsRepository,
  OrganizationClosuresRepository,
  NotificationsRepository,
  OrganizationSlugsRepository,
  AnnouncementsRepository,
  LicenseOrdersRepository,
  PaymentTransfersRepository,
  AuditRepository,
  McpToolCallsRepository,
  AssistantUsageRepository,
  AssistantChatsRepository,
  OneTimeCodesRepository,
  OutboundEmailsRepository,
  PublicReceiptsRepository,
  MemberPortalRepository,
  EvidenceRepository,
  EvidenceDriveRepository,
  LedgerRecordsRepository,
  VoucherCopiesRepository,
  ProgramAnalyticsRepository,
  PointsExpiryRepository,
  BudgetAlertsRepository,
  ExportsRepository,
  ExportJobsRepository,
  MemberInsightsRepository,
  TraceRepository,
];

@Module({
  providers: [
    postgresClientProvider,
    drizzleProvider,
    OrganizationIdentityCipher,
    // eKYC photos and certificates: the identity-files bucket when `IDENTITY_FILES_BUCKET` is set.
    { provide: IdentityFileStore, useFactory: () => new S3IdentityFileStore() },
    // Campaign pictures: the campaign-images bucket when `CAMPAIGN_IMAGES_BUCKET` is set.
    { provide: CampaignImageStore, useFactory: () => new S3CampaignImageStore() },
    ...repositories,
  ],
  exports: [
    DRIZZLE_DB,
    POSTGRES_CLIENT,
    OrganizationIdentityCipher,
    IdentityFileStore,
    CampaignImageStore,
    ...repositories,
  ],
})
export class PostgresModule {}
