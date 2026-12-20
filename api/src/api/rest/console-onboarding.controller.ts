import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import type {
  AccountNotifications,
  ConsoleOnboarding,
  ConsolePhone,
  ConsoleProfile,
  OrganizationVerification,
  PlatformOnboardingMetrics,
  PlatformVerification,
  PlatformNationalId,
  PlatformVerificationDetail,
  PlatformAccountLimit,
  RegisteredBusiness,
  ApplicationCheck,
  SentPhoneCode,
  VerificationCardCheck,
  VerificationChallenge,
  IdentityAccessReport,
  IdentityDataAlert,
} from '@octap/contracts';
import { IdentityAccessService } from '#domain/identity/identity-access.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsolePhoneService } from '#domain/identity/console-phone.service.js';
import { localeFrom } from '#domain/messages/locale.js';
import { AccountNotificationsService } from '#domain/identity/account-notifications.service.js';
import { ConsoleOrganizationsService } from '#domain/identity/console-organizations.service.js';
import { OnboardingMonitorService } from '#domain/identity/onboarding-monitor.service.js';
import {
  MAX_CERTIFICATE_BYTES,
  MAX_FRAMES,
  MAX_PHOTO_BYTES,
  OrganizationVerificationService,
  type AuthorizationFiles,
  type CertificateFile,
  type VerificationUploads,
} from '#domain/identity/organization-verification.service.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import { DocumentFile, ImageFile, Multipart } from './csv-file.decorator.js';
import type {
  ConsolePhoneCodeBodyDto,
  ConsolePhoneVerifyBodyDto,
  ConsoleProfileBodyDto,
  ApplicationCheckBodyDto,
  AuthorizationPapersBodyDto,
  VerificationReviewBodyDto,
  VerificationSubmitBodyDto,
  OnboardingStepBodyDto,
  PlatformOnboardingMetricsQueryDto,
  PlatformAccountQueryDto,
  IdentityConsentBodyDto,
  IdentityAccessQueryDto,
  IdentityDataAlertResolutionBodyDto,
  PlatformAccountLimitBodyDto,
} from '../dto/onboarding.dto.js';
import { AccountLimitsService } from '#domain/identity/account-limits.service.js';

interface ImageResponse {
  setHeader(name: string, value: string): void;
  end(body: Buffer): void;
}

/**
 * Business onboarding (console, Google sign-in): the user's own phone number, then the eKYC check of
 * the person behind an organization. Not open to MCP: these are the person's own steps.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console')
export class ConsoleOnboardingController {
  constructor(
    private readonly phone: ConsolePhoneService,
    private readonly verification: OrganizationVerificationService,
    private readonly organizations: ConsoleOrganizationsService,
    private readonly monitor: OnboardingMonitorService,
    private readonly accountNotifications: AccountNotificationsService,
  ) {}

  /**
   * The account's own notifications, newest 50, outside any organization: its applications (sent,
   * approved, rejected in general words, cancelled), eKYC tries, documents sent or sent back, and the
   * state of the organizations it belongs to. `unreadCount` counts those since it last read them.
   */
  @Get('me/notifications')
  @Header('Cache-Control', 'no-store')
  notifications(@Req() request: ConsoleRequest): Promise<AccountNotifications> {
    return this.accountNotifications.feed(request.consoleIdentity.user.id);
  }

  /** Marks every notification of the account read, up to now. */
  @Post('me/notifications/read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  markNotificationsRead(@Req() request: ConsoleRequest): Promise<{ readAt: string }> {
    return this.accountNotifications.markRead(request.consoleIdentity.user.id);
  }

  /**
   * A page of the setup wizard reached (`TYPE`, `DETAILS`, `REVIEW`, `VERIFY`), for the System
   * Admin's onboarding monitor: where people stop. The same page within half an hour counts once.
   */
  @Post('me/onboarding/steps')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async onboardingStep(@Req() request: ConsoleRequest, @Body() body: OnboardingStepBodyDto): Promise<{ ok: true }> {
    await this.monitor.page(request.consoleIdentity.user.id, body ?? {});
    return { ok: true };
  }

  /** The person's own first and last name: applying needs them. */
  @Put('me/profile')
  @Header('Cache-Control', 'no-store')
  setProfile(@Req() request: ConsoleRequest, @Body() body: ConsoleProfileBodyDto): Promise<ConsoleProfile> {
    return this.phone.profile(request.consoleIdentity.user.id, body ?? {});
  }

  /**
   * The application form's details step, checked before the person goes on: the website and terms
   * pages (public, with content, one domain), and a tax ID or CCCD no other account has.
   */
  @Post('organization-requests/check')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  applicationCheck(@Req() request: ConsoleRequest, @Body() body: ApplicationCheckBodyDto): Promise<ApplicationCheck> {
    return this.organizations.applicationCheck(
      request.consoleIdentity.user.id,
      (body ?? {}) as Record<string, unknown>,
    );
  }

  /** A company as the national tax register lists it, to fill in its name and address. */
  @Get('tax-ids/:taxId')
  @Header('Cache-Control', 'no-store')
  registeredBusiness(@Req() request: ConsoleRequest, @Param('taxId') taxId: string): Promise<RegisteredBusiness> {
    return this.organizations.registeredBusiness(request.consoleIdentity.user.id, taxId);
  }

  /** What the user still has to do before applying: a verified phone, room under the organization limit. */
  @Get('me/onboarding')
  @Header('Cache-Control', 'no-store')
  onboarding(@Req() request: ConsoleRequest): Promise<ConsoleOnboarding> {
    return this.phone.onboarding(request.consoleIdentity.user.id);
  }

  /** A 6-digit code by SMS to a Vietnamese mobile number. */
  @Post('me/phone/code')
  @Header('Cache-Control', 'no-store')
  sendPhoneCode(
    @Req() request: ConsoleRequest,
    @Body() body: ConsolePhoneCodeBodyDto,
    @Ip() ip: string,
  ): Promise<SentPhoneCode> {
    return this.phone.send(
      request.consoleIdentity.user.id,
      body ?? {},
      localeFrom(request.headers['accept-language']),
      ip,
    );
  }

  /** The code: the number becomes the user's verified one. 409 when another account has it. */
  @Post('me/phone')
  @Header('Cache-Control', 'no-store')
  verifyPhone(@Req() request: ConsoleRequest, @Body() body: ConsolePhoneVerifyBodyDto): Promise<ConsolePhone> {
    return this.phone.confirm(request.consoleIdentity.user.id, body ?? {});
  }

  /** The organization's eKYC state, for the person who applied for it (while pending) or its Owner. */
  @Get('organizations/:organizationId/verification')
  @Header('Cache-Control', 'no-store')
  verificationState(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<OrganizationVerification> {
    return this.verification.state(request.consoleIdentity.user.id, orgId);
  }

  /**
   * Gives (`true`) or withdraws (`false`) consent to each purpose of processing the person's identity
   * data, to the wording `version` they saw. Withdrawing deletes what the purpose covered.
   */
  @Put('organizations/:organizationId/verification/consents')
  @Header('Cache-Control', 'no-store')
  setConsents(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: IdentityConsentBodyDto,
  ): Promise<OrganizationVerification> {
    return this.verification.setConsents(
      request.consoleIdentity.user.id,
      orgId,
      body as unknown as Record<string, unknown>,
    );
  }

  /** Verifies the organization with the person's identity, already proven by eKYC: no new check. */
  @Post('organizations/:organizationId/verification/identity')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  verifyWithIdentity(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<OrganizationVerification> {
    return this.verification.verifyWithIdentity(request.consoleIdentity.user.id, orgId);
  }

  /**
   * A company's business registration certificate (PDF or a photo, up to 10 MB), sent by its legal
   * representative once their identity is verified by eKYC. Kept unread for a System Admin, who checks
   * it: the organization is `IN_REVIEW` until they decide. Uses no try.
   */
  @Post('organizations/:organizationId/verification/certificate')
  @Header('Cache-Control', 'no-store')
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'file', maxCount: 1 }], {
      limits: { fileSize: MAX_CERTIFICATE_BYTES, files: 1, fields: 10 },
    }),
  )
  @Multipart([{ name: 'file', kind: 'file', required: true, description: 'The certificate: PDF, JPEG, PNG or WebP' }])
  uploadCertificate(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @UploadedFiles() files: { file?: CertificateFile[] } | undefined,
  ): Promise<OrganizationVerification> {
    return this.verification.uploadCertificate(request.consoleIdentity.user.id, orgId, files);
  }

  /**
   * The papers of someone a company's legal representative authorized, once their own identity is
   * verified by eKYC: the business registration certificate, the authorization letter that
   * representative signed, and both sides of their CCCD (each a PDF or a photo, up to 10 MB), with the
   * representative's name and CCCD. A System Admin checks them by hand: the organization is `IN_REVIEW`
   * until they decide. Uses no try.
   */
  @Post('organizations/:organizationId/verification/authorization')
  @Header('Cache-Control', 'no-store')
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'certificate', maxCount: 1 },
        { name: 'letter', maxCount: 1 },
        { name: 'representativeFront', maxCount: 1 },
        { name: 'representativeBack', maxCount: 1 },
      ],
      { limits: { fileSize: MAX_CERTIFICATE_BYTES, files: 4, fields: 10 } },
    ),
  )
  @Multipart([
    { name: 'certificate', kind: 'file', required: true, description: 'The business registration certificate' },
    {
      name: 'letter',
      kind: 'file',
      required: true,
      description: 'The authorization letter, signed by the legal representative',
    },
    {
      name: 'representativeFront',
      kind: 'file',
      required: true,
      description: 'The front of the legal representative’s CCCD',
    },
    {
      name: 'representativeBack',
      kind: 'file',
      required: true,
      description: 'The back of the legal representative’s CCCD',
    },
    {
      name: 'representativeName',
      kind: 'text',
      required: true,
      description: 'The legal representative’s name, as on their CCCD',
    },
    {
      name: 'representativeNationalId',
      kind: 'text',
      required: true,
      description: 'The legal representative’s CCCD, 12 digits',
    },
  ])
  sendAuthorization(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @UploadedFiles() files: AuthorizationFiles | undefined,
    @Body() body: AuthorizationPapersBodyDto,
  ): Promise<OrganizationVerification> {
    return this.verification.sendAuthorization(request.consoleIdentity.user.id, orgId, files, body ?? {});
  }

  /** A liveness challenge: the actions to photograph, in order, valid 5 minutes, once. */
  @Post('organizations/:organizationId/verification/challenge')
  @Header('Cache-Control', 'no-store')
  verificationChallenge(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<VerificationChallenge> {
    return this.verification.challenge(request.consoleIdentity.user.id, orgId);
  }

  /**
   * The CCCD photos read alone, before the liveness check, so photos that would send the attempt to
   * review are taken again first. Uses no try and keeps nothing; limited to a few an hour.
   */
  @Post('organizations/:organizationId/verification/card-check')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'front', maxCount: 1 },
        { name: 'back', maxCount: 1 },
      ],
      { limits: { fileSize: MAX_PHOTO_BYTES, files: 2, fields: 5 } },
    ),
  )
  @Multipart([
    { name: 'front', kind: 'file', required: true, description: 'The front of the CCCD' },
    { name: 'back', kind: 'file', required: true, description: 'The back of the CCCD' },
  ])
  checkCard(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @UploadedFiles() files: VerificationUploads | undefined,
  ): Promise<VerificationCardCheck> {
    return this.verification.checkCard(request.consoleIdentity.user.id, orgId, files);
  }

  /**
   * The photos: both sides of the CCCD and one per action of the challenge. Passing verifies the
   * organization and approves a pending application; an unsure check goes to a System Admin.
   */
  @Post('organizations/:organizationId/verification/attempts')
  @Header('Cache-Control', 'no-store')
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'front', maxCount: 1 },
        { name: 'back', maxCount: 1 },
        { name: 'frames', maxCount: MAX_FRAMES },
      ],
      { limits: { fileSize: MAX_PHOTO_BYTES, files: MAX_FRAMES + 2, fields: 10 } },
    ),
  )
  @Multipart([
    { name: 'token', kind: 'text', required: true, description: 'The challenge token' },
    { name: 'front', kind: 'file', required: true, description: 'The front of the CCCD' },
    { name: 'back', kind: 'file', required: true, description: 'The back of the CCCD' },
    { name: 'frames', kind: 'files', required: true, description: 'One photo per action, in order' },
    { name: 'mirrored', kind: 'text', required: false, description: '`true` if the photos were flipped like a mirror' },
    {
      name: 'nationalId',
      kind: 'text',
      required: false,
      description: 'The legal representative’s CCCD, for a company (a household’s is on file)',
    },
  ])
  submitVerification(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @UploadedFiles() files: VerificationUploads | undefined,
    @Body() body: VerificationSubmitBodyDto,
  ): Promise<OrganizationVerification> {
    return this.verification.submit(request.consoleIdentity.user.id, orgId, files, body ?? {});
  }
}

/** System Admins: organizations whose eKYC check waits for a person to decide. */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/verifications')
export class PlatformVerificationsController {
  constructor(private readonly verification: OrganizationVerificationService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() request: ConsoleRequest): Promise<PlatformVerification[]> {
    return this.verification.queue(request.consoleIdentity.user.id);
  }

  /**
   * One organization's identity check, whatever its state: the latest check (as the queue shows it,
   * with its photos while kept and a company's certificate), every eKYC attempt, and every decision.
   */
  @Get(':organizationId')
  @Header('Cache-Control', 'no-store')
  detail(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<PlatformVerificationDetail> {
    return this.verification.detail(request.consoleIdentity.user.id, orgId);
  }

  /**
   * The full CCCD on file (a household's owner, or a company's legal representative), for deciding the
   * application. Each look is in the organization's audit log.
   */
  @Get(':organizationId/national-id')
  @Header('Cache-Control', 'no-store')
  nationalId(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<PlatformNationalId> {
    return this.verification.nationalId(request.consoleIdentity.user.id, orgId);
  }

  /** One photo kept for review (`front`, `back`, `frame-N`). Each look is in the organization's audit log. */
  @Get(':organizationId/photos/:name')
  @ImageFile('The photo, as it was taken.')
  async photo(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('name') name: string,
    @Res() res: ImageResponse,
  ): Promise<void> {
    const photo = await this.verification.photo(request.consoleIdentity.user.id, orgId, name);
    res.setHeader('Content-Type', photo.mimetype);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(photo.data);
  }

  /** A company's business registration certificate, as uploaded. Each look is in the organization's audit log. */
  @Get(':organizationId/certificate')
  @DocumentFile('The certificate, as it was uploaded: PDF or a photo.')
  async certificate(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Res() res: ImageResponse,
  ): Promise<void> {
    const file = await this.verification.certificateFile(request.consoleIdentity.user.id, orgId);
    res.setHeader('Content-Type', file.mimetype);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Shown inline from the API's origin: a PDF that carries script runs in a sandbox, with no origin.
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.end(file.data);
  }

  /**
   * One of an authorized person's papers: `letter`, `representative-front` or `representative-back`
   * (the certificate is `.../certificate`). Each look is in the organization's audit log.
   */
  @Get(':organizationId/papers/:name')
  @DocumentFile('The paper, as it was uploaded: PDF or a photo.')
  async paper(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('name') name: string,
    @Res() res: ImageResponse,
  ): Promise<void> {
    const file = await this.verification.paperFile(request.consoleIdentity.user.id, orgId, name);
    res.setHeader('Content-Type', file.mimetype);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Shown inline from the API's origin: a PDF that carries script runs in a sandbox, with no origin.
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.end(file.data);
  }

  @Post(':organizationId/approve')
  @Header('Cache-Control', 'no-store')
  approve(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: VerificationReviewBodyDto,
  ) {
    return this.verification.review(request.consoleIdentity.user.id, orgId, true, body?.reason);
  }

  @Post(':organizationId/reject')
  @Header('Cache-Control', 'no-store')
  reject(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: VerificationReviewBodyDto,
  ) {
    return this.verification.review(request.consoleIdentity.user.id, orgId, false, body?.reason);
  }
}

/**
 * System Admins: the onboarding monitor. Where people who signed in stop (the steps from signing in
 * to a verified organization), why the details step refused them, how eKYC and its service did, the
 * certificates and the review queue.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/onboarding')
export class PlatformOnboardingController {
  constructor(private readonly monitor: OnboardingMonitorService) {}

  @Get('metrics')
  @Header('Cache-Control', 'no-store')
  metrics(
    @Req() request: ConsoleRequest,
    @Query() query: PlatformOnboardingMetricsQueryDto,
  ): Promise<PlatformOnboardingMetrics> {
    return this.monitor.metrics(request.consoleIdentity.user.id, query?.days);
  }
}

/**
 * System Admins: how many organizations one account may hold. Every account has the default (Core's
 * `ORGANIZATIONS_PER_ACCOUNT` setting, 5 unless set); a System Admin can give one its own, with why.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/users')
export class PlatformAccountLimitsController {
  constructor(private readonly accounts: AccountLimitsService) {}

  /** The account with this email: what it holds, its limit, and every change to it. */
  @Get()
  @Header('Cache-Control', 'no-store')
  find(@Req() request: ConsoleRequest, @Query() query: PlatformAccountQueryDto): Promise<PlatformAccountLimit> {
    return this.accounts.find(request.consoleIdentity.user.id, query?.email);
  }

  /** Gives the account its own organization limit, or (`limit: null`) the default back. */
  @Put(':userId/organization-limit')
  @Header('Cache-Control', 'no-store')
  setLimit(
    @Req() request: ConsoleRequest,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() body: PlatformAccountLimitBodyDto,
  ): Promise<PlatformAccountLimit> {
    return this.accounts.setLimit(request.consoleIdentity.user.id, userId, body as unknown as Record<string, unknown>);
  }
}

/**
 * System Admins: who looked at identity files (eKYC photos, registration certificates), and the
 * alerts raised for many looks in an hour or looks outside a review, to resolve with what was found.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform')
export class PlatformIdentityAccessController {
  constructor(private readonly access: IdentityAccessService) {}

  @Get('identity-access')
  @Header('Cache-Control', 'no-store')
  identityAccess(
    @Req() request: ConsoleRequest,
    @Query() query: IdentityAccessQueryDto,
  ): Promise<IdentityAccessReport> {
    return this.access.report(request.consoleIdentity.user.id, query?.days);
  }

  @Post('identity-alerts/:alertId/resolve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  resolveIdentityAlert(
    @Req() request: ConsoleRequest,
    @Param('alertId', ParseUUIDPipe) alertId: string,
    @Body() body: IdentityDataAlertResolutionBodyDto,
  ): Promise<IdentityDataAlert> {
    return this.access.resolve(request.consoleIdentity.user.id, alertId, body as unknown as Record<string, unknown>);
  }
}
