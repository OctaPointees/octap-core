import { Module } from '@nestjs/common';
import { CreditsModule } from './credits/credits.module.js';
import { RewardsModule } from './rewards/rewards.module.js';
import { WebhooksModule } from './webhooks/webhooks.module.js';
import { IdentityModule } from './identity/identity.module.js';
import { MembersModule } from './members/members.module.js';
import { MembershipModule } from './membership/membership.module.js';
import { AdministrationModule } from './administration/administration.module.js';
import { OrganizationsModule } from './organizations/organizations.module.js';
import { McpAuthModule } from './mcp-auth/mcp-auth.module.js';
import { SandboxModule } from './sandbox/sandbox.module.js';
import { AuditModule } from './audit/audit.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { AssistantModule } from './assistant/assistant.module.js';
import { EventsModule } from './events/events.module.js';
import { DeveloperModule } from './developer/developer.module.js';
import { LicensingModule } from './licensing/licensing.module.js';
import { AnalyticsModule } from './analytics/analytics.module.js';
import { ExportsModule } from './exports/exports.module.js';
import { OtpModule } from './otp/otp.module.js';
import { MailModule } from './mail/mail.module.js';
import { ReceiptsModule } from './receipts/receipts.module.js';
import { DisputesModule } from './disputes/disputes.module.js';
import { MemberPortalModule } from './member-portal/member-portal.module.js';
const featureModules = [
  OrganizationsModule,
  AdministrationModule,
  MembersModule,
  MembershipModule,
  CreditsModule,
  RewardsModule,
  WebhooksModule,
  IdentityModule,
  McpAuthModule,
  SandboxModule,
  AuditModule,
  AssistantModule,
  EventsModule,
  DeveloperModule,
  LicensingModule,
  AnalyticsModule,
  ExportsModule,
  NotificationsModule,
  OtpModule,
  MailModule,
  ReceiptsModule,
  MemberPortalModule,
  DisputesModule,
];
@Module({ imports: featureModules, exports: featureModules })
export class DomainModule {}
