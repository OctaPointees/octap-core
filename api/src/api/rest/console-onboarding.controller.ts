import {
  Body,
  Controller,
  Get,
  Header,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import type {
  ConsoleOnboarding,
  ConsolePhone,
  OrganizationVerification,
  PlatformVerification,
  SentPhoneCode,
  VerificationChallenge,
} from '@octap/contracts';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsolePhoneService } from '#domain/identity/console-phone.service.js';
import {
  MAX_FRAMES,
  MAX_PHOTO_BYTES,
  OrganizationVerificationService,
  type VerificationUploads,
} from '#domain/identity/organization-verification.service.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import { ImageFile, Multipart } from './csv-file.decorator.js';
import type {
  ConsolePhoneCodeBodyDto,
  ConsolePhoneVerifyBodyDto,
  VerificationReviewBodyDto,
  VerificationSubmitBodyDto,
} from '../dto/onboarding.dto.js';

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
  ) {}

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
    return this.phone.send(request.consoleIdentity.user.id, body ?? {}, ip);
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
   * The photos: both sides of the CCCD and one per action of the challenge. Passing verifies the
   * organization and approves a pending application; an unsure check goes to a System Admin.
   */
  @Post('organizations/:organizationId/verification')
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
