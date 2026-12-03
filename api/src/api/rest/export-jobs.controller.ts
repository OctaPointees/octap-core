import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { ExportJob, ExportJobLink, ExportJobPage } from '@octap/contracts';
import { ExportJobsService } from '#domain/exports/export-jobs.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import { ConsoleAccessGuard, McpReadAction, type ConsoleRequest } from './console-access.guard.js';
import { FileRedirect } from './csv-file.decorator.js';
import type { ExportLinkBodyDto } from '../dto/console.dto.js';

/** The part of Express's response a redirect needs. */
export interface RedirectResponse {
  setHeader(name: string, value: string): unknown;
  redirect(status: number, url: string): void;
}

function redirectTo(res: RedirectResponse, url: string) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.redirect(302, url);
}

const DOWNLOAD_DESCRIPTION =
  'Redirects to the file for about a minute. Access is checked again first (members and the audit log ' +
  'need an Owner); a job not ready yet is a 409, an expired one a 410.';

/**
 * Background exports (OCT-402), for a file over the streaming limit (`POST …/exports` or `GET
 * …/exports/:file` answer 400 with `error: EXPORT_TOO_LARGE`): the worker writes it, and it is kept
 * for a day. Every start and download is in the organization's audit log.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/export-jobs')
export class ConsoleExportJobsController {
  constructor(private readonly jobs: ExportJobsService) {}

  /** Starts one. It changes no business data, so a read-only MCP connection may ask. */
  @Post()
  @McpReadAction()
  @Header('Cache-Control', 'no-store')
  startExportJob(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: ExportLinkBodyDto,
  ): Promise<ExportJob> {
    return this.jobs.start(req.consoleIdentity.user.id, orgId, { ...body });
  }

  /** The last 50, newest first. A Business Developer doesn't see members or audit-log files. */
  @Get()
  @Header('Cache-Control', 'no-store')
  listExportJobs(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<ExportJobPage> {
    return this.jobs.list(req.consoleIdentity.user.id, orgId);
  }

  @Get(':jobId')
  @Header('Cache-Control', 'no-store')
  getExportJob(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('jobId', ParseUUIDPipe) jobId: string,
  ): Promise<ExportJob> {
    return this.jobs.get(req.consoleIdentity.user.id, orgId, jobId);
  }

  @Get(':jobId/download')
  @FileRedirect(DOWNLOAD_DESCRIPTION)
  async downloadExportJob(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('jobId', ParseUUIDPipe) jobId: string,
    @Res() res: RedirectResponse,
  ): Promise<void> {
    redirectTo(res, await this.jobs.downloadUrl(req.consoleIdentity.user.id, orgId, jobId));
  }

  /**
   * A one-time link to a ready file, for 5 minutes: for a browser (which can't send the console's
   * token on a plain download) and the MCP assistant. Never a storage URL.
   */
  @Post(':jobId/link')
  @McpReadAction()
  @Header('Cache-Control', 'no-store')
  createExportJobLink(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('jobId', ParseUUIDPipe) jobId: string,
  ): Promise<ExportJobLink> {
    return this.jobs.createLink(req.consoleIdentity.user.id, orgId, jobId);
  }
}

/**
 * One-time links to a background export (`POST …/export-jobs/:jobId/link`): the token is the only
 * credential, used once, within 5 minutes; access is checked again as the user who asked.
 */
@Public()
@UseGuards(PublicRateLimitGuard)
@Controller('v1/export-jobs')
export class PublicExportJobsController {
  constructor(private readonly jobs: ExportJobsService) {}

  @Get(':token')
  @FileRedirect(DOWNLOAD_DESCRIPTION + ' The link works once; a used or expired one is a 410.')
  async downloadLinkedExportJob(@Param('token') token: string, @Res() res: RedirectResponse): Promise<void> {
    redirectTo(res, await this.jobs.fromLink(token));
  }
}
