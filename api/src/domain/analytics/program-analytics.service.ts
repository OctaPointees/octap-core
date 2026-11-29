import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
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
import { AnalyticsStore } from '#infra/clients/clickhouse/analytics-store.js';
import { ClickHouseError } from '#infra/clients/clickhouse/clickhouse.client.js';

/** ISO 8601 date-time with an explicit offset or Z, so the server's time zone never decides. */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_MS = 30 * DAY_MS;
/** One row per day comes back, so the window is bounded: a year, plus a day for a leap year. */
const MAX_WINDOW_MS = 366 * DAY_MS;
const KEYS = ['from', 'to'];
const SORTS: PlatformOrganizationAnalyticsSort[] = ['earned', 'redeemed', 'activeMembers', 'enrolledMembers', 'name'];

/**
 * How an organization's points and vouchers actually moved, for its Owner and Business
 * Developers. See `ProgramAnalyticsSummary` in `@octap/contracts` for what each figure means and
 * why it's shown — nothing here is a raw count kept just because the data exists.
 *
 * A System Admin reads the same summary for any organization, the platform's totals, and each
 * organization's figures side by side (OCT-352). Those cross-organization figures are platform-only.
 *
 * One organization's summary comes from the ClickHouse copy once `CLICKHOUSE_URL` is set (OCT-76),
 * so a busy dashboard never runs aggregates on the Postgres the writes use; the access check still
 * reads Postgres. Unset, it comes from Postgres. The platform's cross-organization figures still
 * read Postgres.
 */
@Injectable()
export class ProgramAnalyticsService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly analytics: ProgramAnalyticsRepository,
    private readonly store: AnalyticsStore,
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
    const { totals, enrolledMembers, vouchers, days } =
      organizationId !== null && this.store.enabled
        ? await this.fromStore(organizationId, range)
        : {
            totals: await this.analytics.totals(tx, organizationId, range),
            enrolledMembers: await this.analytics.enrolledMembers(tx, organizationId),
            vouchers: await this.analytics.voucherTotals(tx, organizationId, range),
            days: await this.analytics.dailyTrend(tx, organizationId, range),
          };
    const dailyTrend = days.map((day) => ({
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

  /** The same figures from the ClickHouse copy; 503 while it can't be read. */
  private async fromStore(organizationId: string, range: AnalyticsRange) {
    try {
      const [totals, enrolledMembers, vouchers, days] = await Promise.all([
        this.store.totals(organizationId, range),
        this.store.enrolledMembers(organizationId),
        this.store.voucherTotals(organizationId, range),
        this.store.dailyTrend(organizationId, range),
      ]);
      return { totals, enrolledMembers, vouchers, days };
    } catch (error) {
      if (error instanceof ClickHouseError)
        throw new ServiceUnavailableException('Analytics are temporarily unavailable. Try again in a minute.');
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

function allowOnly(input: Record<string, unknown>, keys: string[]): void {
  const unknown = Object.keys(input).filter((key) => !keys.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
}

function integer(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    throw new BadRequestException(`${name} must be an integer from ${min} to ${max}`);
  return parsed;
}

function parseRange(input: Record<string, unknown>): { from: Date; to: Date } {
  const to = input.to === undefined ? new Date() : parseIso(input.to, 'to');
  const from = input.from === undefined ? new Date(to.getTime() - DEFAULT_WINDOW_MS) : parseIso(input.from, 'from');
  if (from >= to) throw new BadRequestException('from must be before to');
  if (to.getTime() - from.getTime() > MAX_WINDOW_MS)
    throw new BadRequestException('The window can be at most 366 days');
  return { from, to };
}

function parseIso(value: unknown, field: string): Date {
  const date = typeof value === 'string' && ISO_DATE_TIME.test(value) ? new Date(value) : new Date(NaN);
  if (Number.isNaN(date.getTime()))
    throw new BadRequestException(`${field} must be an ISO 8601 date-time with an offset or Z`);
  return date;
}
