import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import type {
  CampaignPerformanceList,
  MemberActivitySummary,
  MemberSegmentPage,
  MemberSegments,
  PointsExpiryReport,
  ProgramAnalyticsSummary,
  ProgramInsights,
  TopMembers,
  VoucherPerformanceList,
  VoucherPlanPreview,
} from '@octap/contracts';
import { MemberInsightsService } from '#domain/analytics/member-insights.service.js';
import { PointsExpiryService } from '#domain/analytics/points-expiry.service.js';
import { ProgramAnalyticsService } from '#domain/analytics/program-analytics.service.js';
import { ProgramInsightsService } from '#domain/analytics/program-insights.service.js';
import { VoucherPlanService } from '#domain/analytics/voucher-plan.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, McpReadAction, type ConsoleRequest } from './console-access.guard.js';
import type {
  MemberSegmentQueryDto,
  PointsExpiryQueryDto,
  ProgramAnalyticsQueryDto,
  TopMembersQueryDto,
  VoucherPerformanceQueryDto,
  VoucherPlanBodyDto,
} from '../dto/console.dto.js';

/**
 * How the organization's points and vouchers actually moved, for its Owner and Business
 * Developers. Defaults to the last 30 days when `from`/`to` are omitted. See
 * `ProgramAnalyticsSummary` for what each figure means and why it is shown.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/analytics')
export class ConsoleAnalyticsController {
  constructor(
    private readonly analytics: ProgramAnalyticsService,
    private readonly insights: ProgramInsightsService,
    private readonly memberInsights: MemberInsightsService,
    private readonly voucherPlans: VoucherPlanService,
    private readonly pointsExpiry: PointsExpiryService,
  ) {}

  @Get('summary')
  @Header('Cache-Control', 'no-store')
  summary(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: ProgramAnalyticsQueryDto,
  ): Promise<ProgramAnalyticsSummary> {
    return this.analytics.summaryAsMember(req.consoleIdentity.user.id, orgId, { ...query });
  }

  /** Each voucher with activity in the window: claimed, redeemed, expired unused. Most claimed first. */
  @Get('vouchers')
  @Header('Cache-Control', 'no-store')
  vouchers(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: VoucherPerformanceQueryDto,
  ): Promise<VoucherPerformanceList> {
    return this.analytics.voucherPerformance(req.consoleIdentity.user.id, orgId, { ...query });
  }

  /**
   * Checks a voucher plan without creating anything: whether Core would accept the voucher, the
   * most it can cost against an optional budget, and estimates from the organization's history
   * (`VoucherPlanPreview`). It changes nothing, so a read-only MCP connection may ask.
   */
  @Post('voucher-plan')
  @McpReadAction()
  @Header('Cache-Control', 'no-store')
  voucherPlan(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: VoucherPlanBodyDto,
  ): Promise<VoucherPlanPreview> {
    return this.voucherPlans.preview(req.consoleIdentity.user.id, orgId, body);
  }

  /** Each campaign whose dates overlap the window: the earns it boosted and its vouchers' use in it. */
  @Get('campaigns')
  @Header('Cache-Control', 'no-store')
  campaigns(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: ProgramAnalyticsQueryDto,
  ): Promise<CampaignPerformanceList> {
    return this.analytics.campaignPerformance(req.consoleIdentity.user.id, orgId, { ...query });
  }

  /**
   * "How are we doing?" in one answer: the window (default 30 days) against the one before it, the
   * budget's runway, vouchers about to expire unused, member segments, top vouchers, and signals.
   */
  @Get('insights')
  @Header('Cache-Control', 'no-store')
  programInsights(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: ProgramAnalyticsQueryDto,
  ): Promise<ProgramInsights> {
    return this.insights.insights(req.consoleIdentity.user.id, orgId, { ...query });
  }

  /**
   * Points held, expired unused and about to expire, and a chart of them by day, week or month in the
   * organization's time zone: expired before now, expiring after. Counted from each earn's points.
   */
  @Get('points-expiry')
  @Header('Cache-Control', 'no-store')
  pointsExpiryReport(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: PointsExpiryQueryDto,
  ): Promise<PointsExpiryReport> {
    return this.pointsExpiry.report(req.consoleIdentity.user.id, orgId, { ...query });
  }

  /** The members who earned, redeemed or used the program the most, or hold the most points (OCT-376). */
  @Get('top-members')
  @Header('Cache-Control', 'no-store')
  topMembers(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: TopMembersQueryDto,
  ): Promise<TopMembers> {
    return this.memberInsights.topMembers(req.consoleIdentity.user.id, orgId, { ...query });
  }

  /** A group of members with something in common, such as points they never used (OCT-376). */
  @Get('member-segments')
  @Header('Cache-Control', 'no-store')
  memberSegment(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: MemberSegmentQueryDto,
  ): Promise<MemberSegmentPage> {
    return this.memberInsights.segment(req.consoleIdentity.user.id, orgId, { ...query });
  }

  /** One member's points, transactions and vouchers in the window, and their first and last activity. */
  @Get('members/:memberId')
  @Header('Cache-Control', 'no-store')
  memberActivity(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Query() query: ProgramAnalyticsQueryDto,
  ): Promise<MemberActivitySummary> {
    return this.analytics.memberActivity(req.consoleIdentity.user.id, orgId, memberId, { ...query });
  }

  /** Members now: active (30 days), lapsing (90 days), dormant, or never transacted. */
  @Get('members')
  @Header('Cache-Control', 'no-store')
  members(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: Record<string, never>,
  ): Promise<MemberSegments> {
    return this.analytics.memberSegments(req.consoleIdentity.user.id, orgId, { ...query });
  }
}
