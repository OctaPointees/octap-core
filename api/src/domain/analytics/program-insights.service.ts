import { Injectable, Logger } from '@nestjs/common';
import {
  BUDGET_ALERT_DEFAULTS,
  type PointsExpirySummary,
  type ProgramCirculation,
  type ProgramInsights,
  type ProgramSignal,
} from '@octap/contracts';
import { IssuanceBudgetService } from '#domain/credits/issuance-budget.service.js';
import { ProgramAnalyticsRepository } from '#infra/db/repositories/program-analytics.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { PointsExpiryService } from './points-expiry.service.js';
import { ProgramAnalyticsService } from './program-analytics.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far ahead `expiringSoon` looks. */
export const EXPIRING_DAYS = 7;
/** A change in points earned this large, either way, is a signal. */
const EARN_CHANGE = 0.2;
const REVERSAL_SHARE = 0.1;

/**
 * "How are we doing?" in one answer (`ProgramInsights`), for the console and the MCP assistant: the
 * window against the one of the same length before it, the budget's runway at the window's pace,
 * vouchers about to expire unused, member segments, the top vouchers, and the signals Core sees in
 * them. Every figure comes from `ProgramAnalyticsService`, so it counts exactly as the summary does,
 * and each read checks the caller's access the same way.
 */
@Injectable()
export class ProgramInsightsService {
  private readonly logger = new Logger(ProgramInsightsService.name);

  constructor(
    private readonly analytics: ProgramAnalyticsService,
    private readonly repository: ProgramAnalyticsRepository,
    private readonly budget: IssuanceBudgetService,
    private readonly pointsExpiry: PointsExpiryService,
    private readonly programs: ProgramsRepository,
  ) {}

  async insights(userId: string, organizationId: string, input: Record<string, unknown>): Promise<ProgramInsights> {
    const current = await this.analytics.summaryAsMember(userId, organizationId, input);
    const from = new Date(current.from);
    const to = new Date(current.to);
    const previousFrom = new Date(from.getTime() - (to.getTime() - from.getTime()));
    const range = { from: current.from, to: current.to };
    const [previous, segments, top] = await Promise.all([
      this.analytics.summaryAsMember(userId, organizationId, { from: previousFrom.toISOString(), to: current.from }),
      this.analytics.memberSegments(userId, organizationId, {}),
      this.analytics.voucherPerformance(userId, organizationId, { ...range, limit: '3' }),
    ]);
    const now = new Date();
    const { expiring, pointsExpiry } = await this.analytics.withMemberAccess(userId, organizationId, async (tx) => ({
      expiring: await this.repository.expiringUnused(
        tx,
        organizationId,
        now,
        new Date(now.getTime() + EXPIRING_DAYS * DAY_MS),
      ),
      pointsExpiry: await this.pointsExpiry.summary(tx, organizationId, { from, to }, now),
    }));
    // The Owner's "days of budget left" alert, so the page and the alert never disagree; while it is
    // off, the default still marks the signal.
    const program = await this.programs.findByOrganization(organizationId);
    const budgetLowDays = program?.budgetAlertDaysLeft ?? BUDGET_ALERT_DEFAULTS.daysLeft!;
    const days = (to.getTime() - from.getTime()) / DAY_MS;
    const earnedPerDay = Math.round((current.circulation.earned / days) * 100) / 100;
    const budget = await this.budget
      .read(organizationId)
      .then((value) => ({
        remaining: value.remaining,
        capacity: value.capacity,
        earnedPerDay,
        daysLeft: earnedPerDay > 0 ? Math.floor(value.remaining / earnedPerDay) : null,
      }))
      .catch((error: unknown) => {
        this.logger.warn(`budget unavailable for insights: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
    return {
      from: current.from,
      to: current.to,
      previous: { from: previous.from, to: previous.to },
      circulation: { current: current.circulation, previous: previous.circulation },
      activeMembers: { current: current.engagement.activeMembers, previous: previous.engagement.activeMembers },
      vouchers: { current: current.vouchers, previous: previous.vouchers },
      budget,
      expiringSoon: { days: EXPIRING_DAYS, vouchers: expiring },
      segments,
      topVouchers: top.items,
      pointsExpiry,
      signals: signalsOf(current.circulation, previous.circulation, budget?.daysLeft ?? null, expiring, segments, {
        budgetLowDays,
        pointsExpiry,
      }),
    };
  }
}

/** The signals in the figures, strongest first by their order here. */
export function signalsOf(
  current: ProgramCirculation,
  previous: ProgramCirculation,
  daysLeft: number | null,
  expiring: number,
  segments: { active: number; lapsing: number },
  options: { budgetLowDays?: number; pointsExpiry?: PointsExpirySummary } = {},
): ProgramSignal[] {
  const signals: ProgramSignal[] = [];
  const budgetLowDays = options.budgetLowDays ?? BUDGET_ALERT_DEFAULTS.daysLeft!;
  if (daysLeft !== null && daysLeft <= budgetLowDays) signals.push({ code: 'BUDGET_LOW', value: daysLeft });
  if (previous.earned > 0) {
    const change = (current.earned - previous.earned) / previous.earned;
    const percent = Math.round(change * 100);
    if (change <= -EARN_CHANGE) signals.push({ code: 'EARN_DOWN', value: percent });
    else if (change >= EARN_CHANGE) signals.push({ code: 'EARN_UP', value: percent });
  }
  if (current.earned > 0 && current.reversed / current.earned >= REVERSAL_SHARE)
    signals.push({ code: 'REVERSALS_HIGH', value: Math.round((current.reversed / current.earned) * 100) });
  if (expiring > 0) signals.push({ code: 'VOUCHERS_EXPIRING', value: expiring });
  if (options.pointsExpiry?.expires && options.pointsExpiry.expiringIn30Days > 0)
    signals.push({ code: 'POINTS_EXPIRING', value: options.pointsExpiry.expiringIn30Days });
  if (segments.lapsing > segments.active) signals.push({ code: 'MEMBERS_LAPSING', value: segments.lapsing });
  return signals;
}
