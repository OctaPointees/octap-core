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
  ],
  exports: [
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
