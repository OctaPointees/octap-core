import { ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { operationShardIndex } from '@octap/chain';
import {
  BUDGET_ALERT_DEFAULTS,
  type BudgetWarningThreshold,
  type IssuanceBudgetAwaiting,
  type IssuanceBudgetDto,
} from '@octap/contracts';
import { SuiTransactionBuilderClient } from '#infra/clients/sui/sui-transaction-builder.client.js';
import {
  ConsoleAccessError,
  ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { ORGANIZATION_BUDGET_TOP_UP_COMMAND } from '#infra/db/repositories/organizations.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import {
  BudgetAlertsRepository,
  notAlertedOn,
  quietNotAlertedFor,
} from '#infra/db/repositories/budget-alerts.repository.js';
import { awaitingUntil, CreditsRepository, type AwaitingEarn } from '#infra/db/repositories/credits.repository.js';
import { programs } from '#infra/db/schema/programs.schema.js';
import { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { eq } from 'drizzle-orm';
import type { ResolvedProgramConfig } from '../programs/program-config.js';
import { ledgerRecordOfCommand } from './ledger-record.js';
import { budgetAlertEmailComposer } from './budget-alert-email.js';

const RECENT_TOP_UPS = 20;
const HOUR_MS = 60 * 60 * 1000;

type Program = typeof programs.$inferSelect;

/** How much of its share the fullest shard has used, 0–100, rounded down. Earns refuse on the fullest. */
export function usedPercentOf(capacity: number, shards: IssuanceBudgetDto['shards']): number {
  if (capacity <= 0 || shards.length === 0) return 0;
  const share = capacity / shards.length;
  const lowest = Math.min(...shards.map((shard) => shard.remaining));
  return Math.max(0, Math.min(100, Math.floor((1 - lowest / share) * 100)));
}

/** The highest of `percents` reached at `usedPercent`, otherwise null. */
export function warningThresholdFor(usedPercent: number, percents: number[]): BudgetWarningThreshold | null {
  const reached = percents.filter((percent) => usedPercent >= percent);
  return reached.length ? Math.max(...reached) : null;
}

/**
 * How many whole days the budget lasts at `last30Days` points a month: the fullest shard, times the
 * shards, since an earn is refused once its shard is dry. Null before the first earn (no pace yet).
 */
export function daysLeftOf(shards: IssuanceBudgetDto['shards'], last30Days: number): number | null {
  if (last30Days <= 0 || shards.length === 0) return null;
  const lowest = Math.min(...shards.map((shard) => shard.remaining));
  return Math.floor((lowest * shards.length) / (last30Days / 30));
}

/**
 * The smallest top-up that sends every waiting earn. A top-up is split evenly over the shards
 * (`splitTopUp`), and each earn draws on its own shard, so the shard shortest of what its earns need
 * sets it.
 */
export function topUpNeededFor(
  shardIds: string[],
  shards: IssuanceBudgetDto['shards'],
  waiting: Pick<AwaitingEarn, 'idempotencyKey' | 'points'>[],
): number {
  if (waiting.length === 0) return 0;
  const owed = new Array<number>(shardIds.length).fill(0);
  for (const earn of waiting) owed[shardIndexOf(earn.idempotencyKey, shardIds.length)] += earn.points;
  const remaining = new Map(shards.map((shard) => [shard.shardId, shard.remaining]));
  const short = Math.max(0, ...owed.map((points, index) => points - (remaining.get(shardIds[index]) ?? 0)));
  return short * shardIds.length;
}

const shardIndexOf = (idempotencyKey: string, count: number) =>
  operationShardIndex(new TextEncoder().encode(idempotencyKey), count);

/** Reads a program's issuance budget from the chain, the only place its live value exists. */
@Injectable()
export class IssuanceBudgetService {
  private readonly logger = new Logger(IssuanceBudgetService.name);

  constructor(
    private readonly programs: ProgramsRepository,
    private readonly operations: OperationsRepository,
    private readonly chain: SuiTransactionBuilderClient,
    private readonly access: ConsoleOrganizationsRepository,
    private readonly alerts: BudgetAlertsRepository,
    private readonly credits: CreditsRepository,
    private readonly outbound: OutboundEmailsService,
  ) {}

  async read(organizationId: string): Promise<IssuanceBudgetDto> {
    const program = await this.programs.findByOrganization(organizationId);
    if (program?.status !== 'ACTIVE' || !program.budgetShardIds?.length) {
      throw new NotFoundException('This organization has no active program');
    }
    let shards: IssuanceBudgetDto['shards'];
    try {
      shards = await this.readShards(program.budgetShardIds);
    } catch {
      throw new ServiceUnavailableException('The budget could not be read from the chain; try again');
    }
    const capacity = await this.capacityOf(organizationId, Number(program.totalBudget));
    const committed =
      Number(program.totalBudget) +
      (await this.operations.sumUnfailedAmounts(organizationId, ORGANIZATION_BUDGET_TOP_UP_COMMAND));
    const topUps = await this.operations.listRecent(organizationId, ORGANIZATION_BUDGET_TOP_UP_COMMAND, RECENT_TOP_UPS);
    const usedPercent = usedPercentOf(capacity, shards);
    const topUpHeadroom = Math.max(0, Number(program.budgetCap) - committed);
    const waiting = await this.credits.listAwaitingBudget(organizationId);
    const topUpNeeded = topUpNeededFor(program.budgetShardIds, shards, waiting);
    const awaiting: IssuanceBudgetAwaiting = {
      earns: waiting.length,
      points: waiting.reduce((total, earn) => total + earn.points, 0),
      topUpNeeded,
      capRaiseNeeded: Math.max(0, topUpNeeded - topUpHeadroom),
      oldestExpiresAt: waiting.length ? awaitingUntil(waiting[0].createdAt).toISOString() : null,
    };
    return {
      organizationId,
      remaining: shards.reduce((total, shard) => total + shard.remaining, 0),
      initialBudget: Number(program.totalBudget),
      capacity,
      budgetCap: Number(program.budgetCap),
      topUpHeadroom,
      warningThreshold: warningThresholdFor(usedPercent, percentsOf(program)),
      usedPercent,
      awaiting,
      shards,
      recentTopUps: topUps.map((operation) => ({
        operationId: operation.id,
        amount: (operation.payload as { amount: number }).amount,
        status: operation.status,
        ledger: ledgerRecordOfCommand(operation),
        createdAt: operation.createdAt.toISOString(),
      })),
      observedAt: new Date().toISOString(),
    };
  }

  private readShards(shardIds: string[]): Promise<IssuanceBudgetDto['shards']> {
    return Promise.all(
      shardIds.map(async (shardId) => ({
        shardId,
        remaining: Number(await this.chain.budgetShardRemaining(shardId)),
      })),
    );
  }

  private async capacityOf(organizationId: string, initialBudget: number): Promise<number> {
    return (
      initialBudget + (await this.operations.sumAppliedAmounts(organizationId, ORGANIZATION_BUDGET_TOP_UP_COMMAND))
    );
  }

  /**
   * Worker-only, every 5 minutes (`BudgetWarningWorker`): for each program, sends the waiting earns a
   * top-up now covers and fails those that waited too long, then the Owner's budget alerts. A program,
   * organization or license that stopped accepting earns gets no alert, and its waiting earns fail.
   * One unreadable program skips only itself.
   */
  async checkWarnings(now = new Date()): Promise<void> {
    const compose = budgetAlertEmailComposer(this.outbound);
    const checked = new Set<string>();
    for (const program of await this.programs.listActive()) {
      checked.add(program.organizationId);
      if (!program.budgetShardIds?.length) continue;
      try {
        if (!(await this.alerts.accepting(program.organizationId, now))) {
          await this.failWaiting(program.organizationId, 'REJECTED', 'The program stopped accepting earns');
          continue;
        }
        const shards = await this.readShards(program.budgetShardIds);
        await this.settleWaiting(program, shards, now);
        await this.checkAlerts(program, await this.readShards(program.budgetShardIds), now, compose);
      } catch (error) {
        this.logger.warn(
          `Could not check the budget of program ${program.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // Earns still waiting in a program that is no longer ACTIVE (paused, closed): nothing will send them.
    for (const organizationId of await this.credits.organizationsAwaitingBudget())
      if (!checked.has(organizationId))
        await this.failWaiting(organizationId, 'REJECTED', 'The program stopped accepting earns');
  }

  /**
   * Oldest first, sends each waiting earn its shard can now cover, setting aside what the ones sent
   * before it will draw. An earn that waited `EARN_AWAITING_BUDGET_HOURS` fails `BUDGET_EXHAUSTED`.
   * An earn only ever draws on its own shard (its key picks it, and the chain dedupes on that key), so
   * one whose shard is dry waits even while another shard has budget.
   */
  private async settleWaiting(program: Program, shards: IssuanceBudgetDto['shards'], now: Date): Promise<void> {
    const waiting = await this.credits.listAwaitingBudget(program.organizationId);
    if (waiting.length === 0) return;
    const left = new Map(shards.map((shard) => [shard.shardId, shard.remaining]));
    const shardIds = program.budgetShardIds!;
    for (const earn of waiting) {
      const shardId = shardIds[shardIndexOf(earn.idempotencyKey, shardIds.length)];
      const available = left.get(shardId) ?? 0;
      if (available >= earn.points) {
        if (await this.credits.releaseAwaitingEarn(earn)) left.set(shardId, available - earn.points);
        continue;
      }
      // Later earns on a shard wait behind an earlier one it can't cover yet: first in, first out.
      left.set(shardId, 0);
      if (awaitingUntil(earn.createdAt) <= now)
        await this.credits.failAwaitingEarn({
          loyaltyTransactionId: earn.transactionId,
          failureCode: 'BUDGET_EXHAUSTED',
          reason: 'No top-up covered it in time',
        });
    }
  }

  private async failWaiting(organizationId: string, failureCode: 'REJECTED', reason: string): Promise<void> {
    for (const earn of await this.credits.listAwaitingBudget(organizationId))
      await this.credits.failAwaitingEarn({ loyaltyTransactionId: earn.transactionId, failureCode, reason });
  }

  /** The Owner's alerts (`BudgetAlertSettings`) for one program. None before its first earn. */
  private async checkAlerts(
    program: Program,
    shards: IssuanceBudgetDto['shards'],
    now: Date,
    compose: ReturnType<typeof budgetAlertEmailComposer>,
  ): Promise<void> {
    const capacity = await this.capacityOf(program.organizationId, Number(program.totalBudget));
    const issuance = await this.alerts.issuance(program.organizationId, now);
    const remaining = shards.reduce((total, shard) => total + shard.remaining, 0);
    const usedPercent = usedPercentOf(capacity, shards);
    const reached = warningThresholdFor(usedPercent, percentsOf(program)) ?? 0;
    const daysLeft = daysLeftOf(shards, issuance.last30Days);
    const waiting = await this.credits.awaitingBudgetSummary(program.organizationId);
    const lowPayload = {
      remaining,
      capacity,
      daysLeft,
      daysLeftThreshold: program.budgetAlertDaysLeft,
      awaitingEarns: waiting.earns,
      awaitingPoints: waiting.points,
    };

    // A fall (a top-up) moves silently, so the percentages passed again alert again.
    if (reached !== program.budgetWarningThreshold) {
      const rose = reached > program.budgetWarningThreshold && issuance.lastEarnAt !== null;
      const claim = {
        set: { budgetWarningThreshold: reached },
        where: eq(programs.budgetWarningThreshold, program.budgetWarningThreshold),
      };
      if (rose)
        await this.alerts.record({
          program,
          claim,
          type: 'budget.low',
          payload: { trigger: 'USED_PERCENT', threshold: reached, ...lowPayload },
          compose,
        });
      else await this.alerts.move(program.id, claim);
    }
    if (!issuance.lastEarnAt) return;

    if (program.budgetAlertDaysLeft !== null && daysLeft !== null && daysLeft <= program.budgetAlertDaysLeft)
      await this.alerts.record({
        program,
        claim: {
          set: { budgetDaysAlertedOn: issuance.date },
          where: notAlertedOn(programs.budgetDaysAlertedOn, issuance.date),
        },
        type: 'budget.low',
        payload: { trigger: 'DAYS_LEFT', threshold: reached, ...lowPayload },
        compose,
      });

    if (program.budgetAlertDailyPoints !== null && issuance.today > Number(program.budgetAlertDailyPoints))
      await this.alerts.record({
        program,
        claim: {
          set: { budgetDailyAlertedOn: issuance.date },
          where: notAlertedOn(programs.budgetDailyAlertedOn, issuance.date),
        },
        type: 'budget.issuance_unusual',
        payload: {
          trigger: 'DAILY_ABOVE',
          points: issuance.today,
          threshold: Number(program.budgetAlertDailyPoints),
          date: issuance.date,
          lastEarnAt: issuance.lastEarnAt.toISOString(),
        },
        compose,
      });

    const quietHours = program.budgetAlertQuietHours;
    if (quietHours !== null && now.getTime() - issuance.lastEarnAt.getTime() >= quietHours * HOUR_MS)
      await this.alerts.record({
        program,
        claim: { set: { budgetQuietAlertedFor: issuance.lastEarnAt }, where: quietNotAlertedFor(issuance.lastEarnAt) },
        type: 'budget.issuance_unusual',
        payload: {
          trigger: 'NO_EARNS',
          points: 0,
          threshold: quietHours,
          date: issuance.date,
          lastEarnAt: issuance.lastEarnAt.toISOString(),
        },
        compose,
      });
  }

  async readAsMember(userId: string, organizationId: string): Promise<IssuanceBudgetDto> {
    try {
      await this.access.withAccess(userId, organizationId, false, async () => undefined);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      throw error;
    }
    return this.read(organizationId);
  }

  /**
   * Whether the shard that owns this key can cover `points`, after the earns already waiting on it:
   * a new earn never goes ahead of one waiting for budget (first in, first out). Best effort: earns
   * still in flight aren't counted, and an unreadable chain answers true, because the chain enforces
   * the budget anyway and an earn it refuses for budget waits like any other.
   */
  async canCover(
    program: ResolvedProgramConfig,
    idempotencyKey: string,
    points: number,
    organizationId?: string,
  ): Promise<boolean> {
    const count = program.budgetShardIds.length;
    const index = shardIndexOf(idempotencyKey, count);
    const shardId = program.budgetShardIds[index];
    let remaining: bigint;
    try {
      remaining = await this.chain.budgetShardRemaining(shardId);
    } catch (error) {
      this.logger.warn(
        `Could not read budget shard ${shardId}; leaving the check to the chain: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return true;
    }
    // Short of it on its own: no need to read what waits.
    if (remaining < BigInt(points)) return false;
    const ahead = organizationId
      ? (await this.credits.listAwaitingBudget(organizationId))
          .filter((earn) => shardIndexOf(earn.idempotencyKey, count) === index)
          .reduce((total, earn) => total + earn.points, 0)
      : 0;
    return remaining - BigInt(ahead) >= BigInt(points);
  }
}

/** The Owner's percentages, lowest first. */
function percentsOf(program: Program): number[] {
  return program.budgetAlertPercents?.length ? program.budgetAlertPercents : BUDGET_ALERT_DEFAULTS.usedPercents;
}
