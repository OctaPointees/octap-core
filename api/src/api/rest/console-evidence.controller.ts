import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type {
  EvidenceBundle,
  EvidenceDriveConnectStart,
  EvidenceDrivePickerSession,
  EvidenceDriveStatus,
  EvidenceHistory,
  EvidencePeriodDetail,
  EvidencePeriodPage,
  EvidenceRecomputation,
} from '@octap/contracts';
import { EvidenceService } from '#domain/audit/evidence.service.js';
import { EvidenceDriveService } from '#domain/audit/evidence-drive.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, type ConsoleRequest } from './console-access.guard.js';
import type { EvidenceDriveConnectBodyDto, EvidenceDriveFolderBodyDto, EvidenceQueryDto } from '../dto/console.dto.js';

interface HeaderResponse {
  setHeader(name: string, value: string): void;
}

/**
 * The organization's sealed audit evidence (OCT-77): the Console's Audit page. Owner only. Read-only:
 * the worker seals periods, nobody creates or edits one here.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/evidence')
export class ConsoleEvidenceController {
  constructor(
    private readonly evidence: EvidenceService,
    private readonly drive: EvidenceDriveService,
  ) {}

  /** The sealed periods, newest first, with how far sealing has reached. */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: EvidenceQueryDto,
  ): Promise<EvidencePeriodPage> {
    return this.evidence.list(req.consoleIdentity.user.id, orgId, query);
  }

  /**
   * Every sealed period, oldest first, as a file for an auditor (`npx @octap/verify history <file>`):
   * each seal, the chain between them, and each Walrus copy are checked without trusting OctaP.
   */
  @Get('history')
  @Header('Cache-Control', 'no-store')
  async fullHistory(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Res({ passthrough: true }) res: HeaderResponse,
  ): Promise<EvidenceHistory> {
    const history = await this.evidence.history(req.consoleIdentity.user.id, orgId);
    res.setHeader('Content-Disposition', `attachment; filename="octap-evidence-history-${orgId}.json"`);
    return history;
  }

  /** The Owner's own copy in Google Drive: whether it is connected, and how far saving has got. */
  @Get('drive')
  @Header('Cache-Control', 'no-store')
  driveStatus(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<EvidenceDriveStatus> {
    return this.drive.status(req.consoleIdentity.user.id, orgId);
  }

  /**
   * Starts connecting a Google Drive: the console sends the Owner to `url`, Google's consent page,
   * which comes back to `returnUrl` with `?drive=` set. Connecting again replaces the Drive and
   * saves every sealed period into a new folder.
   */
  @Post('drive/connect')
  @Header('Cache-Control', 'no-store')
  connectDrive(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: EvidenceDriveConnectBodyDto,
  ): Promise<EvidenceDriveConnectStart> {
    return this.drive.connect(req.consoleIdentity.user.id, orgId, body?.returnUrl);
  }

  /**
   * What the console's Google picker needs for the Owner to choose a folder or shared drive: a
   * short-lived token from their own grant, the picker's browser key and the project number.
   */
  @Post('drive/picker')
  @Header('Cache-Control', 'no-store')
  drivePicker(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<EvidenceDrivePickerSession> {
    return this.drive.pickerSession(req.consoleIdentity.user.id, orgId);
  }

  /**
   * Where to save: a folder or shared drive the Owner picked, or null for their My Drive. Core makes
   * an "OctaP records" folder there and saves every sealed period into it; changing it later saves
   * them all again into the new one. Returns the status after.
   */
  @Put('drive/folder')
  @Header('Cache-Control', 'no-store')
  chooseDriveFolder(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: EvidenceDriveFolderBodyDto,
  ): Promise<EvidenceDriveStatus> {
    return this.drive.chooseFolder(req.consoleIdentity.user.id, orgId, body?.folderId);
  }

  /** Stops saving to Google Drive, and returns the status after. What is already there stays: it is the Owner's. */
  @Delete('drive')
  @Header('Cache-Control', 'no-store')
  disconnectDrive(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<EvidenceDriveStatus> {
    return this.drive.disconnect(req.consoleIdentity.user.id, orgId);
  }

  /** One period: its hashes, its seal on Sui and its copy on Walrus. */
  @Get(':periodId')
  @Header('Cache-Control', 'no-store')
  detail(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('periodId', ParseUUIDPipe) periodId: string,
  ): Promise<EvidencePeriodDetail> {
    return this.evidence.detail(req.consoleIdentity.user.id, orgId, periodId);
  }

  /**
   * For the Verify button: the manifest as sealed and the period recomputed from the database now.
   * The browser checks both against the seal on Sui (`verifyRecomputation` in `@octap/verify`).
   */
  @Get(':periodId/verification')
  @Header('Cache-Control', 'no-store')
  verification(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('periodId', ParseUUIDPipe) periodId: string,
  ): Promise<EvidenceRecomputation> {
    return this.evidence.recompute(req.consoleIdentity.user.id, orgId, periodId);
  }

  /** The period's bundle, as a file to hand to an auditor (`npx @octap/verify <file>`). */
  @Get(':periodId/bundle')
  @Header('Cache-Control', 'no-store')
  async bundle(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('periodId', ParseUUIDPipe) periodId: string,
    @Res({ passthrough: true }) res: HeaderResponse,
  ): Promise<EvidenceBundle> {
    const bundle = await this.evidence.bundle(req.consoleIdentity.user.id, orgId, periodId);
    const day = bundle.manifest.periodStart.replace(/[:]/g, '-');
    res.setHeader('Content-Disposition', `attachment; filename="octap-evidence-${day}.json"`);
    return bundle;
  }
}
