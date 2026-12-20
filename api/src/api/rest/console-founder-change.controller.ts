import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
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
import {
  FOUNDER_CHANGE_MAX_DOCUMENTS,
  FOUNDER_CHANGE_MAX_DOCUMENT_BYTES,
  type FounderChange,
  type PersonVerification,
  type VerificationCardCheck,
  type VerificationChallenge,
} from '@octap/contracts';
import { Public } from '#infra/auth/public.decorator.js';
import { FounderChangeService } from '#domain/identity/founder-change.service.js';
import {
  MAX_FRAMES,
  MAX_PHOTO_BYTES,
  type CertificateFile,
  type VerificationUploads,
} from '#domain/identity/organization-verification.service.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import { DocumentFile, Multipart } from './csv-file.decorator.js';
import type {
  FounderChangeObjectionBodyDto,
  FounderChangeRequestBodyDto,
  PersonVerificationChallengeBodyDto,
  PersonVerificationSubmitBodyDto,
} from '../dto/onboarding.dto.js';

interface FileResponse {
  setHeader(name: string, value: string): void;
  end(body: Buffer): void;
}

/**
 * Changing an organization's founder (console, Google sign-in, Owners), and the person's own eKYC
 * check the new founder may need. Not open to MCP: these are the person's own steps.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console')
export class ConsoleFounderChangeController {
  constructor(private readonly founderChanges: FounderChangeService) {}

  /** The organization's newest founder change, or null. Owners only. */
  @Get('organizations/:organizationId/founder-change')
  @Header('Cache-Control', 'no-store')
  founderChange(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<FounderChange | null> {
    return this.founderChanges.current(request.consoleIdentity.user.id, orgId);
  }

  /**
   * Asks a System Admin to make another active Owner the founder, with the documents that show it: a
   * business registration naming them, or an authorization letter and the legal representative's
   * CCCD. The founder asks for anyone; another Owner asks when the founder can't. It applies once a
   * System Admin approves and the new founder is a verified person (eKYC). Needs the email code.
   */
  @Post('organizations/:organizationId/founder-change')
  @Header('Cache-Control', 'no-store')
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'documents', maxCount: FOUNDER_CHANGE_MAX_DOCUMENTS }], {
      limits: { fileSize: FOUNDER_CHANGE_MAX_DOCUMENT_BYTES, files: FOUNDER_CHANGE_MAX_DOCUMENTS, fields: 5 },
    }),
  )
  @Multipart([
    { name: 'targetUserId', kind: 'text', required: true, description: 'The new founder: an active Owner' },
    { name: 'reason', kind: 'text', required: true, description: 'Why the founder changes, 1–1000 characters' },
    {
      name: 'documents',
      kind: 'files',
      required: true,
      description: `The documents, 1–${FOUNDER_CHANGE_MAX_DOCUMENTS} files: PDF, JPEG, PNG or WebP, 10 MB each`,
    },
  ])
  requestFounderChange(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @UploadedFiles() files: { documents?: CertificateFile[] } | undefined,
    @Body() body: FounderChangeRequestBodyDto,
  ): Promise<FounderChange> {
    return this.founderChanges.request(
      request.consoleIdentity.user.id,
      orgId,
      files,
      (body ?? {}) as unknown as Record<string, unknown>,
    );
  }

  /** The founder objects to a change another Owner asked for, before a System Admin decides. */
  @Post('organizations/:organizationId/founder-change/objection')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  objectToFounderChange(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: FounderChangeObjectionBodyDto,
  ): Promise<FounderChange> {
    return this.founderChanges.object(
      request.consoleIdentity.user.id,
      orgId,
      (body ?? {}) as unknown as Record<string, unknown>,
    );
  }

  /** The Owner who asked, or the founder, calls off a founder change that hasn't applied yet. */
  @Post('organizations/:organizationId/founder-change/cancel')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  cancelFounderChange(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<FounderChange> {
    return this.founderChanges.cancel(request.consoleIdentity.user.id, orgId);
  }

  /** The person's own identity check: whether eKYC verified them, and their attempts. */
  @Get('me/verification')
  @Header('Cache-Control', 'no-store')
  personVerification(@Req() request: ConsoleRequest): Promise<PersonVerification> {
    return this.founderChanges.personState(request.consoleIdentity.user.id);
  }

  /**
   * A liveness challenge for the person's own check, once they agreed to the biometric check
   * (`consentVersion`): the actions to photograph, in order, valid 5 minutes, once.
   */
  @Post('me/verification/challenge')
  @Header('Cache-Control', 'no-store')
  personVerificationChallenge(
    @Req() request: ConsoleRequest,
    @Body() body: PersonVerificationChallengeBodyDto,
  ): Promise<VerificationChallenge> {
    return this.founderChanges.personChallenge(
      request.consoleIdentity.user.id,
      (body ?? {}) as unknown as Record<string, unknown>,
    );
  }

  /**
   * The CCCD photos of the person's own check read alone, before the liveness check, once they agreed to
   * the biometric check (`consentVersion`), so photos that would send it to review are taken again
   * first. Uses no try and keeps nothing; limited to a few an hour.
   */
  @Post('me/verification/card-check')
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
    {
      name: 'consentVersion',
      kind: 'text',
      required: true,
      description: 'The wording version of the biometric-check consent the person was shown',
    },
    { name: 'front', kind: 'file', required: true, description: 'The front of the CCCD' },
    { name: 'back', kind: 'file', required: true, description: 'The back of the CCCD' },
  ])
  personCardCheck(
    @Req() request: ConsoleRequest,
    @UploadedFiles() files: VerificationUploads | undefined,
    @Body() body: PersonVerificationChallengeBodyDto,
  ): Promise<VerificationCardCheck> {
    return this.founderChanges.personCardCheck(
      request.consoleIdentity.user.id,
      files,
      (body ?? {}) as unknown as Record<string, unknown>,
    );
  }

  /**
   * The photos of the person's own check: both sides of the CCCD and one per action, with the CCCD
   * and name as on it. A pass makes them a verified person and applies a founder change approved for
   * them. No photos are kept.
   */
  @Post('me/verification/attempts')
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
    { name: 'nationalId', kind: 'text', required: true, description: 'Your CCCD, 12 digits' },
    { name: 'fullName', kind: 'text', required: true, description: 'Your full name, as on your CCCD' },
    { name: 'front', kind: 'file', required: true, description: 'The front of the CCCD' },
    { name: 'back', kind: 'file', required: true, description: 'The back of the CCCD' },
    { name: 'frames', kind: 'files', required: true, description: 'One photo per action, in order' },
    { name: 'mirrored', kind: 'text', required: false, description: '`true` if the photos were flipped like a mirror' },
  ])
  submitPersonVerification(
    @Req() request: ConsoleRequest,
    @UploadedFiles() files: VerificationUploads | undefined,
    @Body() body: PersonVerificationSubmitBodyDto,
  ): Promise<PersonVerification> {
    return this.founderChanges.personAttempt(
      request.consoleIdentity.user.id,
      files,
      (body ?? {}) as unknown as Record<string, unknown>,
    );
  }
}

/** System Admins: the documents of a founder change (a `TRANSFER_OWNERSHIP` change request). */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/change-requests')
export class PlatformFounderChangeDocumentsController {
  constructor(private readonly founderChanges: FounderChangeService) {}

  /** One file, as uploaded, while the change is going. Each look is in the organization's audit log. */
  @Get(':requestId/documents/:documentId')
  @DocumentFile('The document, as it was uploaded: PDF or a photo.')
  async founderChangeDocument(
    @Req() request: ConsoleRequest,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Res() res: FileResponse,
  ): Promise<void> {
    const file = await this.founderChanges.document(request.consoleIdentity.user.id, requestId, documentId);
    res.setHeader('Content-Type', file.mimetype);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(file.data);
  }
}
