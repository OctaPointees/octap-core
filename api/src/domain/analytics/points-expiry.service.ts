import { BadRequestException, Injectable } from '@nestjs/common';
import {
  NEVER_EXPIRES_MS,
  type PointsExpiryBucket,
  type PointsExpiryReport,
  type PointsExpirySummary,
} from '@octap/contracts';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { PointsExpiryRepository } from '#infra/db/repositories/points-expiry.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { allowOnly, oneOf } from './analytics-query.js';
import { ProgramAnalyticsService } from './program-analytics.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const BUCKETS: readonly PointsExpiryBucket[] = ['DAY', 'WEEK', 'MONTH'];
/** One row per period comes back: at most a year of days, either side of now. */
const MAX_WINDOW_MS = 366 * DAY_MS;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

const NONE: Omit<PointsExpirySummary, 'expires' | 'held'> = {
  expiredUnused: 0,
  expiringIn30Days: 0,
  expiringIn7Days: 0,
  unusedAtExpiryPercent: null,
};

/**
 * Points customers hold, lost to expiry and about to expire (Insights' "Points expiry"), for Owners,
 * Business Developers and the MCP assistant. Counted from the buckets each earn created, see
 * `PointsExpiryRepository`. A program whose points never expire has only `held`.
 */
@Injectable()
export class PointsExpiryService {
  constructor(
    private readonly analytics: ProgramAnalyticsService,
    private readonly repository: PointsExpiryRepository,
    private readonly programs: ProgramsRepository,
  ) {}

  /** The summary for Insights' window, in the caller's access transaction. */
  async summary(
    tx: DrizzleDb,
    organizationId: string,
    range: { from: Date; to: Date },
    now = new Date(),
  ): Promise<PointsExpirySummary> {
    const expires = await this.expires(organizationId);
    const figures = await this.repository.figures(tx, organizationId, range, now);
    return expires ? { expires, ...figures } : { expires, held: figures.held, ...NONE };
  }

  /** `GET …/analytics/points-expiry`: the summary and the chart, by day, week or month. */
  async report(userId: string, organizationId: string, input: Record<string, unknown>): Promise<PointsExpiryReport> {
    allowOnly(input, ['from', 'to', 'bucket']);
    const now = new Date();
    const range = parseExpiryRange(input, now);
    const bucket = oneOf(input.bucket, 'bucket', BUCKETS, 'DAY');
    return this.analytics.withMemberAccess(userId, organizationId, async (tx) => {
      const timeZone = await this.repository.timeZoneOf(tx, organizationId);
      const summary = await this.summary(tx, organizationId, range, now);
      const series = summary.expires
        ? await this.repository.series(tx, organizationId, range, bucket, timeZone, now)
        : [];
      return {
        ...summary,
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        now: now.toISOString(),
        bucket,
        timeZone,
        series: series.map((row) => ({ ...row, start: row.start.toISOString() })),
      };
    });
  }

  private async expires(organizationId: string): Promise<boolean> {
    const program = await this.programs.findByOrganization(organizationId);
    return !!program && program.expiryMs < NEVER_EXPIRES_MS;
  }
}

/** `from`/`to`, either side of now: 30 days before now to 30 days after by default, at most 366 days. */
export function parseExpiryRange(input: Record<string, unknown>, now: Date): { from: Date; to: Date } {
  const from = input.from === undefined ? new Date(now.getTime() - 30 * DAY_MS) : parseIso(input.from, 'from');
  const to = input.to === undefined ? new Date(now.getTime() + 30 * DAY_MS) : parseIso(input.to, 'to');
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
