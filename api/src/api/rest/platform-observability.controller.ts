import { Controller, Get, Header, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import type {
  AuditLogPage,
  PlatformAnalyticsSummary,
  PlatformOrganizationAnalyticsPage,
  PlatformRequestLogDetail,
  PlatformRequestLogErrorGroup,
  PlatformRequestLogPage,
  PlatformRequestLogSummary,
  PlatformRequestLogTail,
  ProgramAnalyticsSummary,
  RequestLogTimeseries,
} from '@octap/contracts';
import { ProgramAnalyticsService } from '#domain/analytics/program-analytics.service.js';
import { AuditLogService } from '#domain/audit/audit-log.service.js';
import { RequestLogsService } from '#domain/developer/request-logs.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type {
  AuditLogQueryDto,
  PlatformOrganizationAnalyticsQueryDto,
  PlatformRequestLogFiltersQueryDto,
  PlatformRequestLogListQueryDto,
  PlatformRequestLogTailQueryDto,
  PlatformRequestLogTimeseriesQueryDto,
  ProgramAnalyticsQueryDto,
} from '../dto/console.dto.js';

/**
 * What a System Admin reads about the platform (OCT-352): analytics across organizations and for
 * one, any organization's audit log, and request logs across organizations. Read-only. Figures
 * across organizations are platform-only. A read of one organization's audit log or request log is
 * recorded in that organization's audit log. Static routes come before `:requestId`.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform')
export class PlatformObservabilityController {
  constructor(
    private readonly analytics: ProgramAnalyticsService,
    private readonly auditLog: AuditLogService,
    private readonly requestLogs: RequestLogsService,
  ) {}

  /** The console summary's figures summed over every organization, plus how many are ACTIVE. */
  @Get('analytics/summary')
  @Header('Cache-Control', 'no-store')
  platformSummary(
    @Req() req: ConsoleRequest,
    @Query() query: ProgramAnalyticsQueryDto,
  ): Promise<PlatformAnalyticsSummary> {
    return this.analytics.platformSummary(req.consoleIdentity.user.id, query);
  }

  /** Each organization's figures in the window, paged and sorted, dormant ones included. */
  @Get('analytics/organizations')
  @Header('Cache-Control', 'no-store')
  organizationFigures(
    @Req() req: ConsoleRequest,
    @Query() query: PlatformOrganizationAnalyticsQueryDto,
  ): Promise<PlatformOrganizationAnalyticsPage> {
    return this.analytics.organizationFigures(req.consoleIdentity.user.id, query);
  }

  /** The summary the organization's own console shows. */
  @Get('organizations/:organizationId/analytics/summary')
  @Header('Cache-Control', 'no-store')
  organizationSummary(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Query() query: ProgramAnalyticsQueryDto,
  ): Promise<ProgramAnalyticsSummary> {
    return this.analytics.summaryForOrganization(req.consoleIdentity.user.id, organizationId, query);
  }

  /**
   * The platform's own audit log: what System Admins did to the platform itself (license plans),
   * newest first. `actorId` reads one admin's.
   */
  @Get('audit-log')
  @Header('Cache-Control', 'no-store')
  platformAuditLog(@Req() req: ConsoleRequest, @Query() query: AuditLogQueryDto): Promise<AuditLogPage> {
    return this.auditLog.listPlatformLog(req.consoleIdentity.user.id, query);
  }

  /** Any organization's audit log, newest first. Recorded in it as `platform.audit_log.read`. */
  @Get('organizations/:organizationId/audit-log')
  @Header('Cache-Control', 'no-store')
  organizationAuditLog(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Query() query: AuditLogQueryDto,
  ): Promise<AuditLogPage> {
    return this.auditLog.listForPlatform(req.consoleIdentity.user.id, organizationId, query);
  }

  /** Calls across organizations, newest first; `organizationId` narrows to one (and is recorded). */
  @Get('request-logs')
  @Header('Cache-Control', 'no-store')
  requestLogList(
    @Req() req: ConsoleRequest,
    @Query() query: PlatformRequestLogListQueryDto,
  ): Promise<PlatformRequestLogPage> {
    return this.requestLogs.listForPlatform(req.consoleIdentity.user.id, query);
  }

  /** RED totals, per category, endpoint, key, and the 20 busiest organizations. */
  @Get('request-logs/summary')
  @Header('Cache-Control', 'no-store')
  requestLogSummary(
    @Req() req: ConsoleRequest,
    @Query() query: PlatformRequestLogFiltersQueryDto,
  ): Promise<PlatformRequestLogSummary> {
    return this.requestLogs.summaryForPlatform(req.consoleIdentity.user.id, query);
  }

  @Get('request-logs/timeseries')
  @Header('Cache-Control', 'no-store')
  requestLogTimeseries(
    @Req() req: ConsoleRequest,
    @Query() query: PlatformRequestLogTimeseriesQueryDto,
  ): Promise<RequestLogTimeseries> {
    return this.requestLogs.timeseriesForPlatform(req.consoleIdentity.user.id, query);
  }

  /** Failed calls grouped by organization, endpoint, status and error code. */
  @Get('request-logs/errors')
  @Header('Cache-Control', 'no-store')
  requestLogErrors(
    @Req() req: ConsoleRequest,
    @Query() query: PlatformRequestLogFiltersQueryDto,
  ): Promise<PlatformRequestLogErrorGroup[]> {
    return this.requestLogs.errorsForPlatform(req.consoleIdentity.user.id, query);
  }

  /**
   * The live tail: poll with the returned cursor and the same filters; the first call (no cursor)
   * starts it now. Narrowed to one organization, it is recorded there once, when it opens.
   */
  @Get('request-logs/tail')
  @Header('Cache-Control', 'no-store')
  requestLogTail(
    @Req() req: ConsoleRequest,
    @Query() query: PlatformRequestLogTailQueryDto,
  ): Promise<PlatformRequestLogTail> {
    return this.requestLogs.tailForPlatform(req.consoleIdentity.user.id, query);
  }

  /** One call by its request id, in whichever organization made it. Recorded in that organization. */
  @Get('request-logs/:requestId')
  @Header('Cache-Control', 'no-store')
  requestLog(
    @Req() req: ConsoleRequest,
    @Param('requestId', ParseUUIDPipe) requestId: string,
  ): Promise<PlatformRequestLogDetail> {
    return this.requestLogs.detailForPlatform(req.consoleIdentity.user.id, requestId);
  }
}
