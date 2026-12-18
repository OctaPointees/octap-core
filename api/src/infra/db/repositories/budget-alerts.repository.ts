import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import type {
  BudgetAlertSettings,
  BudgetIssuanceUnusualEventData,
  BudgetLowEventData,
  WebhookEventType,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { programs } from '../schema/programs.schema.js';
import { recordAudit } from './audit.repository.js';
import { recordEvent } from './events.repository.js';
import { licenseInForce } from './license-enforcement.js';
import { licenseState } from './license-period.js';
import { queueEmail, type NewOutboundEmail } from './outbound-emails.repository.js';

type Program = typeof programs.$inferSelect;

/** What a budget alert's email says, for one Owner. */
export interface BudgetAlertEmailContext {
  organizationId: string;
  organizationName: string;
  /** For the link to the program's budget in the console. */
  organizationSlug: string;
  timeZone: string;
  to: string;
  event:
    | { type: 'budget.low'; data: BudgetLowEventData }
    | { type: 'budget.issuance_unusual'; data: BudgetIssuanceUnusualEventData }
    | { type: 'credits.earn.awaiting_budget'; data: { earns: number; points: number; awaitingUntil: string } };
}

/** Composes one queued email, or null when email isn't set up here. */
export type ComposeBudgetAlertEmail = ((context: BudgetAlertEmailContext) => NewOutboundEmail) | null;

/** Points the program issued: accepted earns, not failed or still waiting for budget. */
const ISSUED = sql`t.transaction_type = 'EARN' and t.status in ('PENDING', 'CONFIRMED', 'REVERSED')`;

export interface Issuance {
  /** Points issued in the 30 days before now. */
  last30Days: number;
  /** Points issued since midnight in the organization's time zone. */
  today: number;
  /** The organization's day now, `YYYY-MM-DD`. */
  date: string;
  /** The last earn accepted, failed or waiting ones included: the store is sending earns. */
  lastEarnAt: Date | null;
}

/**
 * The Owner's budget alerts (`BudgetAlertSettings`, kept on `programs`) and the state that keeps
 * each alert to once per crossing, day or quiet spell. An alert is recorded with a conditional update
 * of that state, so one crossing sends one event however many workers check it, and its event and
 * Owner emails commit together.
 */
@Injectable()
export class BudgetAlertsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** The settings, in the caller's transaction; undefined without a program. */
  async programOf(tx: DrizzleDb, organizationId: string): Promise<Program | undefined> {
    return tx.query.programs.findFirst({ where: eq(programs.organizationId, organizationId) });
  }

  /**
   * Saves the Owner's settings and audits them, old and new. New percentages start their crossings
   * over (`budgetWarningThreshold` back to 0), so the highest one already reached alerts once more.
   */
  async update(tx: DrizzleDb, program: Program, settings: BudgetAlertSettings, now = new Date()): Promise<Program> {
    const before = settingsOf(program);
    const percentsChanged = before.usedPercents.join(',') !== settings.usedPercents.join(',');
    const [updated] = await tx
      .update(programs)
      .set({
        budgetAlertPercents: settings.usedPercents,
        budgetAlertDaysLeft: settings.daysLeft,
        budgetAlertDailyPoints: settings.dailyPoints,
        budgetAlertQuietHours: settings.quietHours,
        budgetAlertEmail: settings.email,
        budgetAlertsUpdatedAt: now,
        ...(percentsChanged ? { budgetWarningThreshold: 0 } : {}),
      })
      .where(eq(programs.id, program.id))
      .returning();
    await recordAudit(tx, {
      organizationId: program.organizationId,
      action: 'budget_alerts.updated',
      targetType: 'program',
      targetId: program.id,
      changes: { before, after: settings },
    });
    return updated;
  }

  /**
   * Whether the organization may be alerted: ACTIVE, not closing, and its license (if any) not past
   * its grace period. Alerts about a program that can't issue would ask the Owner for nothing.
   */
  async accepting(organizationId: string, now = new Date()): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [org] = await tx
        .select({ status: organizations.status, closesAt: organizations.closesAt })
        .from(organizations)
        .where(eq(organizations.id, organizationId));
      if (org?.status !== 'ACTIVE' || org.closesAt) return false;
      const license = await licenseInForce(tx, organizationId, now);
      return !license || licenseState(license.endsAt, now) !== 'EXPIRED';
    });
  }

  /** What the program issued lately, "today" in the organization's time zone. */
  async issuance(organizationId: string, now = new Date()): Promise<Issuance> {
    const [row] = await this.db.execute<{
      last30: string;
      today: string;
      date: string;
      last_earn_at: Date | string | null;
    }>(sql`
      with org as (select time_zone as tz from organizations where id = ${organizationId}),
      day as (
        select (date_trunc('day', ${now.toISOString()}::timestamptz at time zone org.tz) at time zone org.tz) as start,
          to_char(${now.toISOString()}::timestamptz at time zone org.tz, 'YYYY-MM-DD') as date
        from org
      )
      select
        coalesce(sum(t.points_amount) filter (where ${ISSUED}), 0) as last30,
        coalesce(sum(t.points_amount) filter (where ${ISSUED} and t.created_at >= (select start from day)), 0) as today,
        (select date from day) as date,
        -- Newest first on loyalty_tx_org_created_idx: stops at the latest earn, however old.
        (select e.created_at from loyalty_transactions e
          where e.organization_id = ${organizationId} and e.transaction_type = 'EARN'
            and e.created_at <= ${now.toISOString()}::timestamptz
          order by e.created_at desc, e.id desc limit 1) as last_earn_at
      from loyalty_transactions t
      -- The last 30 days only (today is inside them): the worker runs this for every program every 5 minutes.
      where t.organization_id = ${organizationId}
        and t.created_at >= ${now.toISOString()}::timestamptz - interval '30 days'
        and t.created_at <= ${now.toISOString()}::timestamptz`);
    return {
      last30Days: Number(row.last30),
      today: Number(row.today),
      date: row.date,
      lastEarnAt: row.last_earn_at ? new Date(row.last_earn_at) : null,
    };
  }

  /** Moves the alert state without an alert: a percentage left behind by a top-up, or set before any earn. */
  async move(
    programId: string,
    claim: { set: Partial<typeof programs.$inferInsert>; where: SQL | undefined },
  ): Promise<void> {
    await this.db
      .update(programs)
      .set(claim.set)
      .where(and(eq(programs.id, programId), claim.where));
  }

  /**
   * Records one alert: moves the program's alert state with `claim` (a conditional update, so a second
   * worker or a second tick finds nothing to move), then the event and, while the Owner wants them,
   * one email to each active Owner, all in one transaction. Returns whether it was recorded.
   */
  async record<T extends 'budget.low' | 'budget.issuance_unusual'>(params: {
    program: Program;
    claim: { set: Partial<typeof programs.$inferInsert>; where: SQL | undefined };
    type: T;
    payload: T extends 'budget.low' ? BudgetLowEventData : BudgetIssuanceUnusualEventData;
    compose: ComposeBudgetAlertEmail;
  }): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const claimed = await tx
        .update(programs)
        .set(params.claim.set)
        .where(and(eq(programs.id, params.program.id), params.claim.where))
        .returning({ id: programs.id, email: programs.budgetAlertEmail });
      if (claimed.length === 0) return false;
      await recordEvent(tx, {
        organizationId: params.program.organizationId,
        type: params.type as WebhookEventType,
        payload: params.payload,
      } as Parameters<typeof recordEvent>[1]);
      if (claimed[0].email)
        await this.emailOwners(tx, params.program.organizationId, params.compose, {
          type: params.type,
          data: params.payload,
        } as BudgetAlertEmailContext['event']);
      return true;
    });
  }

  /** `emailOwners` in a transaction of its own, while the program's Owner wants alert emails. */
  async emailOwnersIfWanted(
    organizationId: string,
    compose: ComposeBudgetAlertEmail,
    event: BudgetAlertEmailContext['event'],
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const program = await tx.query.programs.findFirst({ where: eq(programs.organizationId, organizationId) });
      if (program?.budgetAlertEmail) await this.emailOwners(tx, organizationId, compose, event);
    });
  }

  /**
   * One email to each active Owner of the organization now (after an ownership change, the new
   * Owners), queued in `tx`. Nothing when email isn't set up.
   */
  async emailOwners(
    tx: Parameters<typeof queueEmail>[0],
    organizationId: string,
    compose: ComposeBudgetAlertEmail,
    event: BudgetAlertEmailContext['event'],
  ): Promise<void> {
    if (!compose) return;
    const [org] = await tx
      .select({ name: organizations.name, slug: organizations.slug, timeZone: organizations.timeZone })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    if (!org) return;
    const owners = await tx
      .select({ email: systemUsers.email })
      .from(organizationMemberships)
      .innerJoin(systemUsers, eq(systemUsers.id, organizationMemberships.systemUserId))
      .where(
        and(
          eq(organizationMemberships.organizationId, organizationId),
          eq(organizationMemberships.role, 'OWNER'),
          eq(organizationMemberships.status, 'ACTIVE'),
        ),
      );
    for (const owner of owners)
      await queueEmail(
        tx,
        compose({
          organizationId,
          organizationName: org.name,
          organizationSlug: org.slug,
          timeZone: org.timeZone,
          to: owner.email,
          event,
        }),
      );
  }
}

/** A program's alert settings as the API shows them. */
export function settingsOf(program: Program): BudgetAlertSettings {
  return {
    usedPercents: [...program.budgetAlertPercents].sort((a, b) => a - b),
    daysLeft: program.budgetAlertDaysLeft,
    dailyPoints: program.budgetAlertDailyPoints,
    quietHours: program.budgetAlertQuietHours,
    email: program.budgetAlertEmail,
  };
}

/** `where` for an alert claimed at most once per organization day. */
export const notAlertedOn = (
  column: typeof programs.budgetDaysAlertedOn | typeof programs.budgetDailyAlertedOn,
  date: string,
): SQL => sql`${column} is distinct from ${date}::date`;

/** `where` for a quiet-spell alert not yet sent about this last earn. */
export const quietNotAlertedFor = (lastEarnAt: Date): SQL | undefined =>
  sql`(${programs.budgetQuietAlertedFor} is null or ${programs.budgetQuietAlertedFor} < ${lastEarnAt.toISOString()}::timestamptz)`;
