import {
  LICENSE_EXPIRY_REMINDER_DAYS,
  LICENSE_GRACE_DAYS,
  type LicenseErrorBody,
  type LicenseExpiryNoticeEventData,
  type LicenseFeature,
  type LicenseLimitRefusedEventData,
  type LicenseRefusalCounts,
  type LicenseTier,
  type PlatformLicenseState,
} from '@octap/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { alias } from 'drizzle-orm/pg-core';
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, lte, ne, notExists, or, sql, type SQL } from 'drizzle-orm';
import { requireNotClosing } from './organization-closures.repository.js';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { licensePlans, licenses, licenseUsage } from '../schema/licensing.schema.js';
import { customers, organizationCustomers } from '../schema/members.schema.js';
import { apiCredentials, organizations } from '../schema/organizations.schema.js';
import { organizationMemberships } from '../schema/auth.schema.js';
import { asOwnRole, withTenant } from '../rls.js';
import {
  activeMemberCount,
  licenseInForce,
  licenseAssistantTokensUsed,
  licenseTransactionsUsed,
  notReplaced,
  requireLicenseFeature,
} from './license-enforcement.js';
import { recordAudit, recordPlatformAudit } from './audit.repository.js';
import { canonicalJson } from './operations.repository.js';
import { ConsoleConflictError } from './console-access.js';
import { recordEvent, recordInternalEvent } from './events.repository.js';
import {
  addMonths,
  daysLeft,
  graceEndsAt,
  licenseExpiryStage,
  licensePeriod,
  licenseState,
  renewalStart,
} from './license-period.js';

/** A second reference to `licenses`, for "a later license of the same organization". */
const later = alias(licenses, 'later');

/** `later` is a license of the same organization, no upgrade replaced, starting after `licenses`' row. */
const laterThan = and(
  eq(later.organizationId, licenses.organizationId),
  isNull(later.replacedByLicenseId),
  or(
    gt(later.startsAt, licenses.startsAt),
    and(eq(later.startsAt, licenses.startsAt), gt(later.createdAt, licenses.createdAt)),
  ),
);

export type LicensePlan = typeof licensePlans.$inferSelect;
export type License = typeof licenses.$inferSelect;
/** What a license is granted from: a plan, or the copy of one an order kept. */
export type GrantedPlan = Pick<LicensePlan, 'id' | 'tier' | 'name' | 'monthlyPriceVnd' | 'entitlements'>;
export type NewLicensePlan = typeof licensePlans.$inferInsert;
export type LicensePlanPatch = Partial<
  Pick<
    NewLicensePlan,
    | 'name'
    | 'monthlyPriceVnd'
    | 'listPriceVnd'
    | 'termMonthsAllowed'
    | 'durationDays'
    | 'entitlements'
    | 'purchasable'
    | 'active'
  >
>;

/** The counts behind a license's limits, for one organization. */
export interface LicenseUsageCounts {
  transactions: number;
  members: number;
  apiKeys: number;
  teamMembers: number;
  assistantTokens: number;
}

/** The System Admin's filters on the license list (OCT-346). */
export interface PlatformLicenseFilter {
  state?: PlatformLicenseState;
  tier?: LicenseTier;
  expiresWithinDays?: number;
  minUsagePercent?: number;
  sort: 'daysLeft' | 'usage';
  limit: number;
  offset: number;
}

/** One organization's row in that list, before the service shapes it. */
export interface PlatformLicenseRow {
  organizationId: string;
  organizationName: string;
  license: Pick<
    License,
    'id' | 'planId' | 'tier' | 'planName' | 'source' | 'startsAt' | 'endsAt' | 'entitlements'
  > | null;
  state: PlatformLicenseState;
  transactions: number;
  members: number;
  apiKeys: number;
  teamMembers: number;
  assistantTokens: number;
  percents: {
    transactionsMonthly: number | null;
    members: number | null;
    apiKeys: number | null;
    teamMembers: number | null;
    assistantTokensMonthly: number | null;
  };
  usagePercent: number | null;
  refusedThisMonth: LicenseRefusalCounts;
}

/**
 * Licenses and the plan catalogue (OCT-329). Plans are platform data, read and written without a
 * tenant. A license is tenant data: it is read and written under its organization's RLS context.
 */
@Injectable()
export class LicensesRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** 402 unless the organization's license includes `feature`; nothing is enforced without one. */
  requireFeature(organizationId: string, feature: LicenseFeature): Promise<void> {
    return requireLicenseFeature(this.db, organizationId, feature);
  }

  /** The whole catalogue, or only what an Owner may buy (active and purchasable). */
  listPlans(offeredOnly: boolean): Promise<LicensePlan[]> {
    return this.db
      .select()
      .from(licensePlans)
      .where(offeredOnly ? and(eq(licensePlans.active, true), eq(licensePlans.purchasable, true)) : undefined)
      .orderBy(asc(licensePlans.monthlyPriceVnd), asc(licensePlans.createdAt));
  }

  /** Every active plan, the trial and granted-only plans included: by tier (the enum's order), then price. */
  listActivePlans(): Promise<LicensePlan[]> {
    return this.db
      .select()
      .from(licensePlans)
      .where(eq(licensePlans.active, true))
      .orderBy(asc(licensePlans.tier), asc(licensePlans.monthlyPriceVnd), asc(licensePlans.createdAt));
  }

  async findPlan(id: string): Promise<LicensePlan | undefined> {
    const [plan] = await this.db.select().from(licensePlans).where(eq(licensePlans.id, id));
    return plan;
  }

  /** A new plan, recorded in the platform audit log (`license_plan.created`) with the System Admin as actor. */
  async createPlan(values: NewLicensePlan): Promise<LicensePlan> {
    return this.db.transaction(async (tx) => {
      const [plan] = await tx.insert(licensePlans).values(values).returning();
      await recordPlatformAudit(tx, {
        action: 'license_plan.created',
        targetType: 'license_plan',
        targetId: plan.id,
        changes: { plan: planFacts(plan) },
      });
      return plan;
    });
  }

  /**
   * Licenses already granted keep their own copy of the entitlements. The last active trial plan
   * can't be turned off: approving an organization grants it, and without one approval is refused.
   * The active trial plans are locked first, so two turning off at once can't both pass.
   */
  async updatePlan(id: string, patch: LicensePlanPatch): Promise<LicensePlan | undefined> {
    return this.db.transaction(async (tx) => {
      if (patch.active === false) {
        const trials = await tx
          .select({ id: licensePlans.id })
          .from(licensePlans)
          .where(and(eq(licensePlans.tier, 'TRIAL'), eq(licensePlans.active, true)))
          .for('update');
        if (trials.length === 1 && trials[0].id === id) throw new LastTrialPlanError();
      }
      const [before] = await tx.select().from(licensePlans).where(eq(licensePlans.id, id)).for('update');
      if (!before) return undefined;
      const [plan] = await tx
        .update(licensePlans)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(licensePlans.id, id))
        .returning();
      // Only what actually changed, by content, as an organization's audit rows do.
      const was = planFacts(before) as Record<string, unknown>;
      const now = planFacts(plan) as Record<string, unknown>;
      const fields = Object.keys(now)
        .filter((key) => canonicalJson(was[key] ?? null) !== canonicalJson(now[key] ?? null))
        .sort();
      if (fields.length > 0)
        await recordPlatformAudit(tx, {
          action: 'license_plan.updated',
          targetType: 'license_plan',
          targetId: id,
          changes: {
            fields,
            from: Object.fromEntries(fields.map((key) => [key, was[key] ?? null])),
            to: Object.fromEntries(fields.map((key) => [key, now[key] ?? null])),
          },
        });
      return plan;
    });
  }

  /** Whether the organization exists, whatever its status. Read as the connection owner. */
  async organizationExists(organizationId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    return row !== undefined;
  }

  /**
   * The license in force at `at`: the latest one that has started and wasn't replaced by an upgrade,
   * expired or not (an expired one still says what the organization had). `undefined` when it never
   * had one.
   */
  async current(organizationId: string, at: Date, db: DrizzleDb = this.db): Promise<License | undefined> {
    return withTenant(db, organizationId, async (tx) => {
      const [license] = await tx
        .select()
        .from(licenses)
        .where(and(eq(licenses.organizationId, organizationId), lte(licenses.startsAt, at), notReplaced))
        .orderBy(desc(licenses.startsAt), desc(licenses.createdAt))
        .limit(1);
      return license;
    });
  }

  /**
  /**
   * Grants `months` of `plan` (OCT-329 part 3), in one transaction; see `renewLicenseIn` for when it
   * starts. A System Admin's grant (`source: ADMIN`) is audited. `undefined` when the organization
   * doesn't exist.
   */
  async renew(params: {
    organizationId: string;
    plan: LicensePlan;
    months: number;
    source: License['source'];
    now?: Date;
  }): Promise<LicenseGrant | undefined> {
    return this.db.transaction(async (tx) => {
      // Closing (#19): a System Admin grants no license time after the closing date.
      if (params.source === 'ADMIN') await requireNotClosing(tx, params.organizationId);
      const granted = await renewLicenseIn(tx, params);
      if (granted && params.source === 'ADMIN') {
        await recordAudit(tx, {
          organizationId: params.organizationId,
          action: 'license.granted',
          targetType: 'license',
          targetId: granted.license.id,
          changes: {
            kind: granted.kind,
            planId: params.plan.id,
            tier: granted.license.tier,
            months: params.months,
            bonusDays: granted.bonusDays,
            startsAt: granted.license.startsAt.toISOString(),
            endsAt: granted.license.endsAt.toISOString(),
            replaced: granted.replaced.map((license) => license.id),
          },
        });
      }
      return granted;
    });
  }

  /**
   * One pass of the expiry notices (`LicenseExpiryWorker`), across every organization: an RLS
   * exception, like the outbox trim. For each organization's latest license that is within 30 days
   * of its end, records `license.expiry_notice` for the step it has reached (see
   * `licenseExpiryStage`), if that step is past the one already sent. The step moves forward with a
   * conditional update in the same transaction as the event, so a step is sent once, even with
   * several workers. A license that was renewed (a later one exists) sends nothing more when the next
   * license includes all its features. When it lacks some, the reminders before `endsAt` still go out,
   * naming them (`featuresLost`), but no `GRACE` or `EXPIRED`: the next license starts on time. When
   * steps passed unseen only the current one is sent. Returns how many notices were recorded.
   */
  async recordExpiryNotices(now = new Date(), pageSize = 200): Promise<number> {
    const horizon = new Date(now.getTime() + LICENSE_EXPIRY_REMINDER_DAYS[0] * 24 * 60 * 60 * 1000);
    let sent = 0;
    let after: { endsAt: Date; id: string } | undefined;
    for (;;) {
      const page = await this.db
        .select({ license: licenses })
        .from(licenses)
        .innerJoin(organizations, eq(organizations.id, licenses.organizationId))
        .where(
          and(
            ne(organizations.status, 'ARCHIVED'),
            // Closing: it can't renew, so it isn't asked to. Cancelled, the next pass sends the current step.
            isNull(organizations.closesAt),
            lte(licenses.endsAt, horizon),
            notReplaced,
            or(isNull(licenses.expiryNoticeStage), ne(licenses.expiryNoticeStage, 'EXPIRED')),
            // A renewed license is looked at only until its end, for the reminders: whether its next
            // one drops a feature is checked below.
            or(notExists(this.db.select({ id: later.id }).from(later).where(laterThan)), gt(licenses.endsAt, now)),
            after
              ? or(gt(licenses.endsAt, after.endsAt), and(eq(licenses.endsAt, after.endsAt), gt(licenses.id, after.id)))
              : undefined,
          ),
        )
        .orderBy(asc(licenses.endsAt), asc(licenses.id))
        .limit(pageSize);
      for (const { license } of page) {
        const stage = licenseExpiryStage(license.startsAt, license.endsAt, now);
        if (!stage) continue;
        // Compared in SQL with the stored row: its timestamps are finer than a JavaScript Date.
        const [next] = await this.db
          .select({ planName: later.planName, entitlements: later.entitlements })
          .from(later)
          .innerJoin(licenses, eq(licenses.id, license.id))
          .where(laterThan)
          .orderBy(asc(later.startsAt), asc(later.createdAt))
          .limit(1);
        const featuresLost = next
          ? license.entitlements.features.filter((feature) => !next.entitlements.features.includes(feature))
          : [];
        if (next && (featuresLost.length === 0 || stage === 'GRACE' || stage === 'EXPIRED')) continue;
        const recorded = await this.db.transaction(async (tx) => {
          // Enum order is the step order, so `<` means "an earlier step".
          const [moved] = await tx
            .update(licenses)
            .set({ expiryNoticeStage: stage })
            .where(
              and(
                eq(licenses.id, license.id),
                or(isNull(licenses.expiryNoticeStage), lt(licenses.expiryNoticeStage, stage)),
              ),
            )
            .returning({ id: licenses.id });
          if (!moved) return false;
          const payload: LicenseExpiryNoticeEventData = {
            licenseId: license.id,
            stage,
            tier: license.tier,
            planName: license.planName,
            endsAt: license.endsAt.toISOString(),
            graceEndsAt: graceEndsAt(license.endsAt).toISOString(),
            daysLeft: daysLeft(license.endsAt, now),
            featuresLost,
            nextPlanName: next?.planName ?? null,
          };
          await recordEvent(tx, { organizationId: license.organizationId, type: 'license.expiry_notice', payload });
          return true;
        });
        if (recorded) sent += 1;
      }
      if (page.length < pageSize) return sent;
      const last = page[page.length - 1].license;
      after = { endsAt: last.endsAt, id: last.id };
    }
  }

  /**
   * Counts a request refused with 402 (OCT-346) on the license month in force at `now`, in its own
   * transaction: the refused request's transaction has rolled back, taking anything written in it
   * along. A transaction turned away (`LICENSE_EXPIRED`, or `LICENSE_LIMIT_REACHED` on
   * `transactionsMonthly`) adds to `refused_transactions`, and the month's first one records
   * `license.limit_refused` for the Owner's console and the platform feed. One more member, API key
   * or team member refused adds to `refused_resources` only: whoever tried got the 402 already. A
   * missing feature isn't counted. Returns the month's counts, or `null` when nothing was counted.
   */
  async recordRefusal(
    organizationId: string,
    refusal: LicenseErrorBody,
    now = new Date(),
  ): Promise<LicenseRefusalCounts | null> {
    if (refusal.code === 'LICENSE_FEATURE_NOT_INCLUDED') return null;
    const code = refusal.code;
    const transaction = code === 'LICENSE_EXPIRED' || refusal.limit === 'transactionsMonthly';
    return this.db.transaction(async (tx) => {
      const license = await licenseInForce(tx, organizationId, now);
      if (!license) return null;
      const period = licensePeriod(license.startsAt, license.endsAt, now);
      return withTenant(tx, organizationId, async (inner) => {
        await inner
          .insert(licenseUsage)
          .values({ organizationId, licenseId: license.id, periodStart: period.start, periodEnd: period.end })
          .onConflictDoNothing({ target: [licenseUsage.licenseId, licenseUsage.periodStart] });
        const [row] = await inner
          .update(licenseUsage)
          .set({
            ...(transaction
              ? { refusedTransactions: sql`${licenseUsage.refusedTransactions} + 1` }
              : { refusedResources: sql`${licenseUsage.refusedResources} + 1` }),
            lastRefusedAt: now,
            updatedAt: now,
          })
          .where(and(eq(licenseUsage.licenseId, license.id), eq(licenseUsage.periodStart, period.start)))
          .returning({ transactions: licenseUsage.refusedTransactions, resources: licenseUsage.refusedResources });
        if (transaction && row.transactions === 1) {
          const payload: LicenseLimitRefusedEventData = {
            licenseId: license.id,
            tier: license.tier,
            planName: license.planName,
            code,
            limit: code === 'LICENSE_EXPIRED' ? null : 'transactionsMonthly',
            used: refusal.used ?? null,
            allowed: refusal.allowed ?? null,
            periodStart: period.start.toISOString(),
            periodEnd: period.end.toISOString(),
          };
          await recordInternalEvent(inner, { organizationId, type: 'license.limit_refused', payload });
        }
        return row;
      });
    });
  }

  /**
   * Every license the organization had, newest first, each with the license months it counted
   * transactions in (OCT-346). Replaced licenses are included: they are history too. Read in the
   * caller's transaction, under the organization's RLS context.
   */
  async history(
    organizationId: string,
    db: DrizzleDb = this.db,
  ): Promise<{ license: License; months: (typeof licenseUsage.$inferSelect)[] }[]> {
    return withTenant(db, organizationId, async (tx) => {
      const all = await tx
        .select()
        .from(licenses)
        .where(eq(licenses.organizationId, organizationId))
        .orderBy(desc(licenses.startsAt), desc(licenses.createdAt));
      const months = await tx
        .select()
        .from(licenseUsage)
        .where(eq(licenseUsage.organizationId, organizationId))
        .orderBy(desc(licenseUsage.periodStart));
      return all.map((license) => ({ license, months: months.filter((month) => month.licenseId === license.id) }));
    });
  }

  /**
   * Every organization that isn't archived, with its license in force and what it uses, for the
   * System Admin (OCT-346), in one query: each organization's current license (a lateral join, the
   * same rule as `licenseInForce`), that license month's `license_usage` row, and the members, API
   * keys and team counted per organization. The percentages are worked out in SQL, so filtering and
   * sorting by them happens before the page is cut. Read as the connection's own role, like the
   * other platform reads.
   */
  async listForPlatform(
    filter: PlatformLicenseFilter,
    now = new Date(),
  ): Promise<{ rows: PlatformLicenseRow[]; total: number }> {
    const at = sql`${now.toISOString()}::timestamptz`;
    const current = this.db
      .select({
        id: licenses.id,
        planId: licenses.planId,
        tier: licenses.tier,
        planName: licenses.planName,
        source: licenses.source,
        startsAt: licenses.startsAt,
        endsAt: licenses.endsAt,
        entitlements: licenses.entitlements,
      })
      .from(licenses)
      .where(and(eq(licenses.organizationId, organizations.id), lte(licenses.startsAt, now), notReplaced))
      .orderBy(desc(licenses.startsAt), desc(licenses.createdAt))
      .limit(1)
      .as('current');
    const members = this.db
      .select({ organizationId: organizationCustomers.organizationId, n: count().as('members_n') })
      .from(organizationCustomers)
      .innerJoin(customers, eq(customers.id, organizationCustomers.customerId))
      .where(and(eq(organizationCustomers.status, 'ACTIVE'), eq(customers.status, 'ACTIVE')))
      .groupBy(organizationCustomers.organizationId)
      .as('members');
    const keys = this.db
      .select({ organizationId: apiCredentials.organizationId, n: count().as('keys_n') })
      .from(apiCredentials)
      .where(eq(apiCredentials.status, 'ACTIVE'))
      .groupBy(apiCredentials.organizationId)
      .as('keys');
    const team = this.db
      .select({ organizationId: organizationMemberships.organizationId, n: count().as('team_n') })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.status, 'ACTIVE'),
          inArray(organizationMemberships.role, ['OWNER', 'BUSINESS_DEVELOPER']),
        ),
      )
      .groupBy(organizationMemberships.organizationId)
      .as('team');
    // The month the counter is kept for: the one `now` falls in, or the last one once `endsAt` has
    // passed (`licensePeriod`). Its row is matched by its stored bounds, so no month arithmetic here.
    const counted = sql`least(${at}, ${current.endsAt} - interval '1 millisecond')`;
    const used = {
      transactionsMonthly: sql`coalesce(${licenseUsage.transactions}, 0)`,
      members: sql`coalesce(${members.n}, 0)`,
      apiKeys: sql`coalesce(${keys.n}, 0)`,
      teamMembers: sql`coalesce(${team.n}, 0)`,
      assistantTokensMonthly: sql`coalesce(${licenseUsage.assistantTokens}, 0)`,
    };
    // floor(used × 100 / allowed): whole numbers divide down. A limit of null (none) gives null.
    const percent = (key: keyof typeof used): SQL<number | null> =>
      sql<
        number | null
      >`((${used[key]})::bigint * 100 / ((${current.entitlements} -> 'limits' ->> ${key})::bigint))::int`;
    const rows = this.db
      .select({
        organizationId: sql<string>`${organizations.id}`.as('organization_id'),
        organizationName: sql<string>`${organizations.name}`.as('organization_name'),
        licenseId: sql<string | null>`${current.id}`.as('license_id'),
        planId: sql<string | null>`${current.planId}`.as('plan_id'),
        tier: sql<LicenseTier | null>`${current.tier}`.as('tier'),
        planName: sql<string | null>`${current.planName}`.as('plan_name'),
        source: sql<License['source'] | null>`${current.source}`.as('source'),
        startsAt: sql<string | null>`${current.startsAt}`.as('starts_at'),
        endsAt: sql<string | null>`${current.endsAt}`.as('ends_at'),
        entitlements: sql<License['entitlements'] | null>`${current.entitlements}`.as('entitlements'),
        state: sql<PlatformLicenseState>`case
          when ${current.id} is null then 'NONE'
          when ${at} < ${current.endsAt} then 'ACTIVE'
          when ${at} < ${current.endsAt} + make_interval(days => ${LICENSE_GRACE_DAYS}) then 'GRACE'
          else 'EXPIRED' end`.as('state'),
        transactions: sql<number>`(${used.transactionsMonthly})::int`.as('transactions'),
        members: sql<number>`(${used.members})::int`.as('members_used'),
        apiKeys: sql<number>`(${used.apiKeys})::int`.as('api_keys_used'),
        teamMembers: sql<number>`(${used.teamMembers})::int`.as('team_used'),
        assistantTokens: sql<number>`(${used.assistantTokensMonthly})::bigint`
          .mapWith(Number)
          .as('assistant_tokens_used'),
        refusedTransactions: sql<number>`coalesce(${licenseUsage.refusedTransactions}, 0)`.as('refused_transactions'),
        refusedResources: sql<number>`coalesce(${licenseUsage.refusedResources}, 0)`.as('refused_resources'),
        transactionsPercent: percent('transactionsMonthly').as('transactions_percent'),
        membersPercent: percent('members').as('members_percent'),
        apiKeysPercent: percent('apiKeys').as('api_keys_percent'),
        teamMembersPercent: percent('teamMembers').as('team_percent'),
        assistantTokensPercent: percent('assistantTokensMonthly').as('assistant_tokens_percent'),
        // greatest() skips nulls, and is null only when every one is.
        usagePercent: sql<
          number | null
        >`greatest(${percent('transactionsMonthly')}, ${percent('members')}, ${percent('apiKeys')}, ${percent('teamMembers')}, ${percent('assistantTokensMonthly')})`.as(
          'usage_percent',
        ),
      })
      .from(organizations)
      .leftJoinLateral(current, sql`true`)
      .leftJoin(
        licenseUsage,
        and(
          eq(licenseUsage.licenseId, current.id),
          lte(licenseUsage.periodStart, counted),
          gt(licenseUsage.periodEnd, counted),
        ),
      )
      .leftJoin(members, eq(members.organizationId, organizations.id))
      .leftJoin(keys, eq(keys.organizationId, organizations.id))
      .leftJoin(team, eq(team.organizationId, organizations.id))
      .where(ne(organizations.status, 'ARCHIVED'))
      .as('rows');
    const horizon = new Date(now.getTime() + (filter.expiresWithinDays ?? 0) * 24 * 60 * 60 * 1000);
    const where = and(
      filter.state ? eq(rows.state, filter.state) : undefined,
      filter.tier ? eq(rows.tier, filter.tier) : undefined,
      filter.expiresWithinDays !== undefined
        ? and(eq(rows.state, 'ACTIVE'), lte(rows.endsAt, horizon.toISOString()))
        : undefined,
      filter.minUsagePercent !== undefined ? sql`${rows.usagePercent} >= ${filter.minUsagePercent}` : undefined,
    );
    const page = await this.db
      .select()
      .from(rows)
      .where(where)
      .orderBy(
        ...(filter.sort === 'usage'
          ? [sql`${rows.usagePercent} desc nulls last`, sql`${rows.endsAt} asc nulls last`]
          : [sql`${rows.endsAt} asc nulls last`, sql`${rows.usagePercent} desc nulls last`]),
        asc(rows.organizationId),
      )
      .limit(filter.limit)
      .offset(filter.offset);
    const [{ total }] = await this.db.select({ total: count() }).from(rows).where(where);
    return {
      total,
      rows: page.map((row) => ({
        organizationId: row.organizationId,
        organizationName: row.organizationName,
        license: row.licenseId
          ? {
              id: row.licenseId,
              planId: row.planId!,
              tier: row.tier!,
              planName: row.planName!,
              source: row.source!,
              startsAt: new Date(row.startsAt!),
              endsAt: new Date(row.endsAt!),
              entitlements: row.entitlements!,
            }
          : null,
        state: row.state,
        transactions: row.transactions,
        members: row.members,
        apiKeys: row.apiKeys,
        teamMembers: row.teamMembers,
        assistantTokens: Number(row.assistantTokens),
        percents: {
          transactionsMonthly: row.transactionsPercent,
          members: row.membersPercent,
          apiKeys: row.apiKeysPercent,
          teamMembers: row.teamMembersPercent,
          assistantTokensMonthly: row.assistantTokensPercent,
        },
        usagePercent: row.usagePercent,
        refusedThisMonth: { transactions: row.refusedTransactions, resources: row.refusedResources },
      })),
    };
  }

  /**
   * What counts against the limits now. Transactions are this license month's counter (accepted
   * earns, redeems and paid voucher claims, less the ones that failed); the rest are counted as they
   * stand.
   */
  async usage(organizationId: string, license: Pick<License, 'id'>, periodStart: Date): Promise<LicenseUsageCounts> {
    return withTenant(this.db, organizationId, async (tx) => {
      // One connection per transaction: the queries run one after another.
      const [apiKeys] = await tx
        .select({ n: count() })
        .from(apiCredentials)
        .where(and(eq(apiCredentials.organizationId, organizationId), eq(apiCredentials.status, 'ACTIVE')));
      // Memberships are only visible to their own user under RLS, so the team is counted as the
      // connection's own role, still for this organization only.
      const [team] = await asOwnRole(tx, (own) =>
        own
          .select({ n: count() })
          .from(organizationMemberships)
          .where(
            and(
              eq(organizationMemberships.organizationId, organizationId),
              eq(organizationMemberships.status, 'ACTIVE'),
              inArray(organizationMemberships.role, ['OWNER', 'BUSINESS_DEVELOPER']),
            ),
          ),
      );
      return {
        transactions: await licenseTransactionsUsed(tx, organizationId, license, periodStart),
        members: await activeMemberCount(tx, organizationId),
        apiKeys: apiKeys.n,
        teamMembers: team.n,
        assistantTokens: await licenseAssistantTokensUsed(tx, license, periodStart),
      };
    });
  }
}

/** How long the trial lasts when its plan doesn't say. */
const DEFAULT_TRIAL_DAYS = 14;

/** Approval needs a trial to grant, and the catalogue has no active trial plan. */
export class NoTrialPlanError extends ConsoleConflictError {
  constructor() {
    super('No trial plan is active. Turn one on in the license plans before approving an organization.');
  }
}

/** Turning off the only active trial plan, which approval needs. */
export class LastTrialPlanError extends ConsoleConflictError {
  constructor() {
    super(
      'This is the only active trial plan, and approving an organization grants it. Add or turn on another trial plan first.',
    );
  }
}

/**
 * Grants the trial to an organization that was just approved, in the approval's transaction, so an
 * approved organization always has a license (OCT-329): an organization without one would have no
 * limits at all. Throws `NoTrialPlanError` when the catalogue has no active trial plan, so the
 * approval rolls back (the last active trial plan can't be turned off, see `updatePlan`).
 */
export async function grantTrialLicense(tx: DrizzleDb, organizationId: string, now = new Date()): Promise<void> {
  // An organization that already has a license (one migrated in, or granted by hand) keeps it: a
  // trial started now would be the latest license and replace it.
  const [existing] = await withTenant(tx, organizationId, (inner) =>
    inner.select({ id: licenses.id }).from(licenses).where(eq(licenses.organizationId, organizationId)).limit(1),
  );
  if (existing) return;
  // The newest active trial plan, so one the System Admin adds takes over from the old one.
  const [plan] = await tx
    .select()
    .from(licensePlans)
    .where(and(eq(licensePlans.tier, 'TRIAL'), eq(licensePlans.active, true)))
    .orderBy(desc(licensePlans.createdAt))
    .limit(1);
  if (!plan) throw new NoTrialPlanError();
  const endsAt = new Date(now.getTime() + (plan.durationDays ?? DEFAULT_TRIAL_DAYS) * 24 * 60 * 60 * 1000);
  await insertLicense(tx, { organizationId, plan, source: 'TRIAL', startsAt: now, endsAt });
}

/**
 * Writes a license with the plan's current entitlements. A purchase stores the plan's monthly
 * price as the amount paid. All other sources store zero. Joins the caller's transaction under
 * the organization's tenant.
 */
export async function insertLicense(
  tx: DrizzleDb,
  params: { organizationId: string; plan: GrantedPlan; source: License['source']; startsAt: Date; endsAt: Date },
): Promise<License> {
  return withTenant(tx, params.organizationId, async (inner) => {
    const [license] = await inner
      .insert(licenses)
      .values({
        organizationId: params.organizationId,
        planId: params.plan.id,
        tier: params.plan.tier,
        planName: params.plan.name,
        entitlements: params.plan.entitlements,
        monthlyPriceVnd: params.source === 'PURCHASE' ? params.plan.monthlyPriceVnd : 0,
        source: params.source,
        startsAt: params.startsAt,
        endsAt: params.endsAt,
      })
      .returning();
    return license;
  });
}

/** Plan tiers from lowest to highest: buying a higher one than the license in force is an upgrade. */
const TIER_RANK: Record<License['tier'], number> = { TRIAL: 0, STARTER: 1, GROWTH: 2, ENTERPRISE: 3 };
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How a grant was placed. `NEW`: there was nothing working, so it starts now. `RENEWAL`: it follows
 * the latest license from its `endsAt`. `UPGRADE`: a higher tier than the license in force, so it
 * starts now and the licenses it replaced are worth `bonusDays` more of it.
 */
export type LicenseGrantKind = 'NEW' | 'RENEWAL' | 'UPGRADE';

export interface LicenseGrant {
  license: License;
  kind: LicenseGrantKind;
  /** On an upgrade, the license in force and any queued after it, now replaced. */
  replaced: License[];
  bonusDays: number;
}

/**
 * Grants `months` of `plan` to an organization, in the caller's transaction. The organization row is
 * locked first, so two grants at once queue up and the second sees the first.
 *
 * - **Upgrade**, when the plan's tier is higher than the license in force and that license hasn't
 *   expired: the new license starts now. The remaining time of the license in force and of any
 *   queued after it is valued at each license's stored monthly price paid, which is zero for
 *   grants. That value is added as whole days of the new plan (rounded down; none when the new
 *   plan's price is zero). Those licenses are marked replaced and kept as history. A purchase
 *   is charged the plan's full price, so an order's amount never depends on the day it is paid.
 * - Otherwise (the same tier, a lower one, or nothing working), it follows the latest license from
 *   its `endsAt` while that is active or in grace, so renewing early or late loses no day, and starts
 *   now once it has expired or when there is none.
 *
 * `undefined` when the organization doesn't exist.
 */
export async function renewLicenseIn(
  tx: DrizzleDb,
  params: { organizationId: string; plan: GrantedPlan; months: number; source: License['source']; now?: Date },
): Promise<LicenseGrant | undefined> {
  const now = params.now ?? new Date();
  const { organizationId, plan } = params;
  const [organization] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .for('update');
  if (!organization) return undefined;
  const { inForce, queued } = await withTenant(tx, organizationId, async (inner) => {
    const ofOrganization = and(eq(licenses.organizationId, organizationId), notReplaced);
    const [started] = await inner
      .select()
      .from(licenses)
      .where(and(ofOrganization, lte(licenses.startsAt, now)))
      .orderBy(desc(licenses.startsAt), desc(licenses.createdAt))
      .limit(1);
    const upcoming = await inner
      .select()
      .from(licenses)
      .where(and(ofOrganization, gt(licenses.startsAt, now)))
      .orderBy(asc(licenses.startsAt), asc(licenses.createdAt));
    return { inForce: started as License | undefined, queued: upcoming };
  });

  const upgrade =
    inForce !== undefined &&
    licenseState(inForce.endsAt, now) !== 'EXPIRED' &&
    TIER_RANK[plan.tier] > TIER_RANK[inForce.tier];
  if (!upgrade) {
    const latest = queued.at(-1) ?? inForce;
    const startsAt = renewalStart(latest, now);
    const license = await insertLicense(tx, {
      organizationId,
      plan,
      source: params.source,
      startsAt,
      endsAt: addMonths(startsAt, params.months),
    });
    return { license, kind: startsAt === now ? 'NEW' : 'RENEWAL', replaced: [], bonusDays: 0 };
  }

  const replaced = [inForce, ...queued];
  // Remaining days of each replaced license times its stored monthly price paid.
  const leftVndDays = replaced.reduce((sum, old) => {
    const left = Math.max(0, old.endsAt.getTime() - Math.max(old.startsAt.getTime(), now.getTime()));
    return sum + old.monthlyPriceVnd * (left / DAY_MS);
  }, 0);
  const bonusDays = plan.monthlyPriceVnd > 0 ? Math.floor(leftVndDays / plan.monthlyPriceVnd + 1e-9) : 0;
  const license = await insertLicense(tx, {
    organizationId,
    plan,
    source: params.source,
    startsAt: now,
    endsAt: new Date(addMonths(now, params.months).getTime() + bonusDays * DAY_MS),
  });
  await withTenant(tx, organizationId, (inner) =>
    inner
      .update(licenses)
      .set({ replacedByLicenseId: license.id })
      .where(
        inArray(
          licenses.id,
          replaced.map((old) => old.id),
        ),
      ),
  );
  return { license, kind: 'UPGRADE', replaced, bonusDays };
}

/** A plan's terms for the platform audit log: everything a System Admin sets, nothing else. */
function planFacts(plan: LicensePlan) {
  return {
    tier: plan.tier,
    name: plan.name,
    monthlyPriceVnd: plan.monthlyPriceVnd,
    listPriceVnd: plan.listPriceVnd,
    termMonthsAllowed: plan.termMonthsAllowed,
    durationDays: plan.durationDays,
    entitlements: plan.entitlements,
    purchasable: plan.purchasable,
    active: plan.active,
  };
}
