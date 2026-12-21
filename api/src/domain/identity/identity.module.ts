import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { CacheModule } from '#infra/cache/cache.module.js';
import { ApiCredentialsModule } from '#infra/auth/api-credentials.module.js';
import { EnokiModule } from '#infra/clients/enoki/enoki.module.js';
import { SuiTransactionBuilderModule } from '#infra/clients/sui/sui-transaction-builder.module.js';
import { OtpModule } from '#domain/otp/otp.module.js';
import { MailModule } from '#domain/mail/mail.module.js';
import { IdentityService } from './identity.service.js';
import { CustomerPhoneService } from './customer-phone.service.js';
import { SponsoredTransactionService } from './sponsored-transaction.service.js';
import { SignerService } from './signer.service.js';
import { ConsoleIdentityService } from './console-identity.service.js';
import { ConsoleSessionService } from './console-session.service.js';
import { ConsoleEmailCodeService } from './console-email-code.service.js';
import { ConsoleOrganizationsService } from './console-organizations.service.js';
import { ConsoleApiCredentialsService } from './console-api-credentials.service.js';
import { MemberPortalSignInService } from './member-portal-sign-in.service.js';
import { GoogleIdentityClient } from '#infra/clients/google/google-identity.client.js';
import { EkycClient } from '#infra/clients/ekyc/ekyc.client.js';
import { BusinessRegistryClient } from '#infra/clients/vietqr/business-registry.client.js';
import { WebsiteProbeClient } from '#infra/clients/web/website-probe.client.js';
import { ConsolePhoneService } from './console-phone.service.js';
import { AccountNotificationsService } from './account-notifications.service.js';
import { OnboardingMonitorService } from './onboarding-monitor.service.js';
import { AccountLimitsService } from './account-limits.service.js';
import { IdentityAccessService } from './identity-access.service.js';
import { OrganizationVerificationService } from './organization-verification.service.js';
import { FounderChangeService } from './founder-change.service.js';

@Module({
  imports: [
    PostgresModule,
    CacheModule,
    EnokiModule,
    SuiTransactionBuilderModule,
    ApiCredentialsModule,
    OtpModule,
    MailModule,
  ],
  providers: [
    IdentityService,
    CustomerPhoneService,
    SponsoredTransactionService,
    ConsoleIdentityService,
    ConsoleSessionService,
    ConsoleEmailCodeService,
    GoogleIdentityClient,
    ConsoleOrganizationsService,
    ConsoleApiCredentialsService,
    SignerService,
    MemberPortalSignInService,
    EkycClient,
    BusinessRegistryClient,
    WebsiteProbeClient,
    ConsolePhoneService,
    OrganizationVerificationService,
    FounderChangeService,
    OnboardingMonitorService,
    AccountLimitsService,
    IdentityAccessService,
    AccountNotificationsService,
  ],
  exports: [
    AccountNotificationsService,
    OnboardingMonitorService,
    AccountLimitsService,
    IdentityAccessService,
    ConsolePhoneService,
    OrganizationVerificationService,
    FounderChangeService,
    IdentityService,
    CustomerPhoneService,
    SponsoredTransactionService,
    ConsoleIdentityService,
    ConsoleSessionService,
    ConsoleEmailCodeService,
    GoogleIdentityClient,
    ConsoleOrganizationsService,
    ConsoleApiCredentialsService,
    SignerService,
    MemberPortalSignInService,
  ],
})
export class IdentityModule {}
