import { once } from 'node:events';
import {
  Body,
  Controller,
  Get,
  Header,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { ExportLink } from '@octap/contracts';
import { ExportsService, type ExportPlan } from '#domain/exports/exports.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import { ConsoleAccessGuard, McpReadAction, type ConsoleRequest } from './console-access.guard.js';
import { CsvFile } from './csv-file.decorator.js';
import type { ExportLinkBodyDto, ExportQueryDto } from '../dto/console.dto.js';

/** The part of Express's response a streamed file needs. */
export interface FileResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string): unknown;
  write(chunk: string): boolean;
  end(): void;
  destroy(error?: Error): void;
  once(event: 'drain' | 'close', listener: () => void): unknown;
}

const CHUNK = 64 * 1024;
const logger = new Logger('CsvExport');

/**
 * Streams a planned file: headers first (every check already passed), then the lines in 64 KB chunks,
 * waiting whenever the client reads slower than Core writes. A failure halfway cuts the connection, so
 * a broken file never looks complete.
 */
export async function sendCsv(res: FileResponse, plan: ExportPlan, lines: AsyncIterable<string>): Promise<void> {
  res.status(200);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${plan.filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Export-Rows', String(plan.rows));
  let buffer = '';
  try {
    for await (const line of lines) {
      buffer += line;
      if (buffer.length >= CHUNK) {
        if (!res.write(buffer)) await once(res as never, 'drain');
        buffer = '';
      }
    }
    if (buffer) res.write(buffer);
    res.end();
  } catch (error) {
    logger.error(`export ${plan.dataset} failed: ${error instanceof Error ? error.message : String(error)}`);
    res.destroy(error instanceof Error ? error : undefined);
  }
}

const FILE_DESCRIPTION =
  "A CSV file (UTF-8 with a byte order mark, RFC 4180, dates in the organization's time zone). `file` is " +
  '`transactions.csv`, `members.csv` (Owner only), `vouchers.csv`, `program-report.csv` or `audit-log.csv` ' +
  '(Owner only). A file over 100,000 rows is refused with a 400 before anything is sent.';

/**
 * CSV exports for the console: the file itself, or a download link for the MCP assistant (or a share).
 * Every export is in the organization's audit log.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/exports')
export class ConsoleExportsController {
  constructor(private readonly exports: ExportsService) {}

  /** A link to the file, for 5 minutes, used once. It changes nothing, so a read-only MCP connection may ask. */
  @Post()
  @McpReadAction()
  @Header('Cache-Control', 'no-store')
  createExportLink(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: ExportLinkBodyDto,
  ): Promise<ExportLink> {
    return this.exports.createLink(req.consoleIdentity.user.id, orgId, { ...body });
  }

  @Get(':file')
  @CsvFile(FILE_DESCRIPTION)
  async downloadExport(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('file') file: string,
    @Query() query: ExportQueryDto,
    @Res() res: FileResponse,
  ): Promise<void> {
    const plan = await this.exports.plan(req.consoleIdentity.user.id, orgId, file, { ...query });
    await sendCsv(res, plan, this.exports.lines(plan));
  }
}

/**
 * Download links (`POST …/exports`): the token in the path is the only credential, used once, within 5
 * minutes; the file is made as the user who asked for it, with their access checked again now.
 */
@Public()
@UseGuards(PublicRateLimitGuard)
@Controller('v1/exports')
export class PublicExportsController {
  constructor(private readonly exports: ExportsService) {}

  @Get(':token/:file')
  @CsvFile(FILE_DESCRIPTION + ' The link works once; a used or expired one is a 410.')
  async downloadLinkedExport(@Param('token') token: string, @Res() res: FileResponse): Promise<void> {
    const plan = await this.exports.fromLink(token);
    await sendCsv(res, plan, this.exports.lines(plan));
  }
}
