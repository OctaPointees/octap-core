import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  CampaignPerformanceList,
  MemberActivitySummary,
  MemberSegments,
  VoucherPerformanceList,
  PlatformAnalyticsSummary,
  PlatformOrganizationAnalyticsPage,
  PlatformOrganizationAnalyticsSort,
  ProgramAnalyticsSummary,
} from '@octap/contracts';
import {
  ProgramAnalyticsRepository,
  type AnalyticsRange,
} from '#infra/db/repositories/program-analytics.repository.js';
import { ConsoleAccessError, ConsoleNotFoundError } from '#infra/db/repositories/console-access.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { allowOnly, integer, parseRange } from './analytics-query.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const KEYS = ['from', 'to'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A member's last earn or redemption within this many days: active; within `DORMANT_DAYS`: lapsing. */
export const ACTIVE_DAYS = 30;
export const DORMANT_DAYS = 90;
const SORTS: PlatformOrganizationAnalyticsSort[] = ['earned', 'redeemed', 'activeMembers', 'enrolledMembers', 'name'];

/**
 * How an organization's points and vouchers actually moved, for its Owner and Business
 * Developers. See `ProgramAnalyticsSummary` in `@octap/contracts` for what each figure means and
 * why it's shown — nothing here is a raw count kept just because the data exists.
 *
 * A System Admin reads the same summary for any organization, the platform's totals, and each
 * organization's figures side by side (OCT-352). Those cross-organization figures are platform-only.
 */
@Injectable()
export class ProgramAnalyticsService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly analytics: ProgramAnalyticsRepository,
  ) {}

  async summaryAsMember(
    userId: string,
    organizationId: string,
    input: Record<string, unknown>,
  ): Promise<ProgramAnalyticsSummary> {
    allowOnly(input, KEYS);
    const range = parseRange(input);
    try {
      return await this.organizations.withAccess(userId, organizationId, false, (tx) =>
        this.summarize(tx, organizationId, range),
      );
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      throw error;
    }
  }

  /** How each voucher did in the window, most claimed first; optionally one campaign's vouchers. */
  async voucherPerformance(
    userId: string,
    organizationId: string,
    input: Record<string, unknown>,
  ): Promise<VoucherPerformanceList> {
    allowOnly(input, [...KEYS, 'campaignId', 'limit']);
    const range = parseRange(input);
    const limit = integer(input.limit, 'limit', 50, 1, 100);
    if (input.campaignId !== undefined && (typeof input.campaignId !== 'string' || !UUID.test(input.campaignId)))
      throw new BadRequestException('campaignId must be a UUID');
    const campaignId = input.campaignId as string | undefined;
    const rows = await this.asMember(userId, organizationId, (tx) =>
      this.analytics.voucherFigures(tx, organizationId, range, { campaignId, limit }),
    );
    return { from: range.from.toISOString(), to: range.to.toISOString(), items: rows };
  }

  /** What each campaign whose dates overlap the window did in it. */
  async campaignPerformance(
    userId: string,
    organizationId: string,
    input: Record<string, unknown>,
  ): Promise<CampaignPerformanceList> {
    allowOnly(input, KEYS);
    const range = parseRange(input);
    const rows = await this.asMember(userId, organizationId, (tx) =>
      this.analytics.campaignFigures(tx, organizationId, range),
    );
    return {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      items: rows.map((row) => ({ ...row, startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString() })),
    };
  }

  /** One member's activity in the window and over all time; 404 for a member of another organization. */
  async memberActivity(
    userId: string,
    organizationId: string,
    memberId: string,
    input: Record<string, unknown>,
  ): Promise<MemberActivitySummary> {
    allowOnly(input, KEYS);
    const range = parseRange(input);
    const activity = await this.asMember(userId, organizationId, (tx) =>
      this.analytics.memberActivity(tx, organizationId, memberId, range),
    );
    if (!activity) throw new NotFoundException('Member not found');
    const { totals, lifetime } = activity;
    return {
      memberId,
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      points: {
        earned: totals.earned,
        redeemed: totals.redeemed,
        reversed: totals.reversedEarned + totals.reversedRedeemed,
        net: totals.earned - totals.redeemed - totals.reversedEarned + totals.reversedRedeemed,
      },
      lifetime: {
        earned: lifetime.earned,
        redeemed: lifetime.redeemed,
        reversed: lifetime.reversedEarned + lifetime.reversedRedeemed,
        net: lifetime.earned - lifetime.redeemed - lifetime.reversedEarned + lifetime.reversedRedeemed,
      },
      transactions: { earns: activity.earns, redemptions: activity.redemptions },
      firstActivityAt: activity.firstActivityAt?.toISOString() ?? null,
      lastActivityAt: activity.lastActivityAt?.toISOString() ?? null,
      vouchers: { held: activity.vouchersHeld, usedInWindow: activity.vouchersUsed },
    };
  }

  /** Where the members are now, by their last CONFIRMED earn or redemption. */
  async memberSegments(
    userId: string,
    organizationId: string,
    input: Record<string, unknown>,
  ): Promise<MemberSegments> {
    allowOnly(input, []);
    const now = new Date();
    const counts = await this.asMember(userId, organizationId, (tx) =>
      this.analytics.segmentCounts(
        tx,
        organizationId,
        new Date(now.getTime() - ACTIVE_DAYS * DAY_MS),
        new Date(now.getTime() - DORMANT_DAYS * DAY_MS),
      ),
    );
    return { asOf: now.toISOString(), ...counts, activeDays: ACTIVE_DAYS, dormantDays: DORMANT_DAYS };
  }

  /** Platform: the summary the organization's own console shows, for any organization in any status. */
  async summaryForOrganization(
    userId: string,
    organizationId: string,
    input: Record<string, unknown>,
  ): Promise<ProgramAnalyticsSummary> {
    allowOnly(input, KEYS);
    const range = parseRange(input);
    return this.asPlatformAdmin(userId, organizationId, (tx) => this.summarize(tx, organizationId, range));
  }

  /** Platform: the same figures summed over every organization. */
  async platformSummary(userId: string, input: Record<string, unknown>): Promise<PlatformAnalyticsSummary> {
    allowOnly(input, KEYS);
    const range = parseRange(input);
    return this.asPlatformAdmin(userId, null, async (tx) => ({
      ...(await this.summarize(tx, null, range)),
      activeOrganizations: await this.analytics.activeOrganizations(tx),
    }));
  }

  /** Platform: each organization's figures in the window, sorted and paged, dormant ones included. */
  async organizationFigures(
    userId: string,
    input: Record<string, unknown>,
  ): Promise<PlatformOrganizationAnalyticsPage> {
    allowOnly(input, [...KEYS, 'page', 'limit', 'sort']);
    const range = parseRange(input);
    const page = integer(input.page, 'page', 1, 1, 10_000);
    const limit = integer(input.limit, 'limit', 25, 1, 100);
    const sort = input.sort === undefined ? 'earned' : (input.sort as PlatformOrganizationAnalyticsSort);
    if (!SORTS.includes(sort)) throw new BadRequestException(`sort must be one of ${SORTS.join(', ')}`);
    const { rows, total } = await this.asPlatformAdmin(userId, null, (tx) =>
      this.analytics.byOrganization(tx, range, { sort, page, limit }),
    );
    return { from: range.from.toISOString(), to: range.to.toISOString(), items: rows, page, limit, total };
  }

  /** One organization (under its tenant context) or, with `null`, every organization. */
  private async summarize(tx: DrizzleDb, organizationId: string | null, range: AnalyticsRange) {
    const totals = await this.analytics.totals(tx, organizationId, range);
    const enrolledMembers = await this.analytics.enrolledMembers(tx, organizationId);
    const vouchers = await this.analytics.voucherTotals(tx, organizationId, range);
    const dailyTrend = (await this.analytics.dailyTrend(tx, organizationId, range)).map((day) => ({
      start: day.start.toISOString(),
      earned: day.earned,
      redeemed: day.redeemed,
    }));
    return {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      circulation: {
        earned: totals.earned,
        redeemed: totals.redeemed,
        reversed: totals.reversedEarned + totals.reversedRedeemed,
        net: totals.earned - totals.redeemed - totals.reversedEarned + totals.reversedRedeemed,
      },
      engagement: { activeMembers: totals.activeMembers, enrolledMembers },
      vouchers,
      dailyTrend,
    };
  }

  /** Runs `action` as an active Owner or Business Developer of the organization, as the summary. */
  withMemberAccess<T>(userId: string, organizationId: string, action: (tx: DrizzleDb) => Promise<T>) {
    return this.asMember(userId, organizationId, action);
  }

  /** An active Owner or Business Developer of the organization, as the summary. */
  private async asMember<T>(userId: string, organizationId: string, action: (tx: DrizzleDb) => Promise<T>) {
    try {
      return await this.organizations.withAccess(userId, organizationId, false, action);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      throw error;
    }
  }

  private async asPlatformAdmin<T>(
    userId: string,
    organizationId: string | null,
    action: (tx: DrizzleDb) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.organizations.withPlatformAdmin(userId, organizationId, action);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin access is required');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Organization not found');
      throw error;
    }
  }
}
