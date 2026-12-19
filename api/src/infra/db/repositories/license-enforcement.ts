import { HttpException } from '@nestjs/common';
import { and, count, desc, eq, gt, lte, sql, isNull } from 'drizzle-orm';
import {
  LICENSE_TRANSACTION_HARD_LIMIT_PERCENT,
  LICENSE_USAGE_THRESHOLDS,
  type LicenseErrorBody,
  type LicenseFeature,
  type LicenseLimits,
} from '@octap/contracts';
import type { DrizzleDb } from '../postgres.provider.js';
import { licenses, licenseUsage } from '../schema/licensing.schema.js';
import { customers, organizationCustomers } from '../schema/members.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { asOwnRole, withTenant } from '../rls.js';
import { recordEvent } from './events.repository.js';
import { licensePeriod, licenseState } from './license-period.js';

type License = typeof licenses.$inferSelect;

/**
 * A request the organization's license doesn't allow (OCT-329): a feature it doesn't include, or a
 * limit it has used up. Always 402, with a body that says which, so the console and SDKs can offer
 * an upgrade instead of an error.
 */
export class LicenseLimitError extends HttpException {
  /**
   * The organization refused, so the refusal can be counted once the request has rolled back
   * (`LicenseRefusalInterceptor`, OCT-346). Not part of the response body.
   */
  readonly organizationId: string | undefined;
  constructor(body: Omit<LicenseErrorBody, 'statusCode'>, organizationId?: string) {
    super({ statusCode: 402, ...body }, 402);
    this.organizationId = organizationId;
  }
  get body(): LicenseErrorBody {
    return this.getResponse() as LicenseErrorBody;
  }
}

/** The new transactions a license month allows: 110% of the plan's limit. */
export const transactionHardLimit = (limit: number): number =>
  Math.floor((limit * LICENSE_TRANSACTION_HARD_LIMIT_PERCENT) / 100);

/** A license no upgrade has replaced: the only kind that can be in force. */
export const notReplaced = isNull(licenses.replacedByLicenseId);

/**
 * The license in force at `at` (the latest that has started and wasn't replaced by an upgrade),
 * read in the caller's transaction.
 * `undefined` when the organization never had one: nothing is enforced then.
 */
export async function licenseInForce(tx: DrizzleDb, organizationId: string, at: Date): Promise<License | undefined> {
  return withTenant(tx, organizationId, async (inner) => {
    const [license] = await inner
      .select()
      .from(licenses)
      .where(and(eq(licenses.organizationId, organizationId), lte(licenses.startsAt, at), notReplaced))
      .orderBy(desc(licenses.startsAt), desc(licenses.createdAt))
      .limit(1);
    return license;
  });
}

/** Refuses with 402 unless the license in force includes `feature`. No license: allowed. */
export async function requireLicenseFeature(
  tx: DrizzleDb,
  organizationId: string,
  feature: LicenseFeature,
  now = new Date(),
): Promise<void> {
  const license = await licenseInForce(tx, organizationId, now);
  if (!license || license.entitlements.features.includes(feature)) return;
  throw new LicenseLimitError({
    code: 'LICENSE_FEATURE_NOT_INCLUDED',
    feature,
    message: `The ${license.planName} license doesn't include ${feature}. Upgrade the license to use it.`,
  });
}

/**
 * The members that count against the license: active here and not blocked or unverified globally,
 * the same test as `member-eligibility`. The global status isn't visible under a tenant, so this is
 * read as the connection's own role, still for this organization only.
 */
export async function activeMemberCount(tx: DrizzleDb, organizationId: string): Promise<number> {
  const [row] = await asOwnRole(tx, (own) =>
    own
      .select({ n: count() })
      .from(organizationCustomers)
      .innerJoin(customers, eq(customers.id, organizationCustomers.customerId))
      .where(
        and(
          eq(organizationCustomers.organizationId, organizationId),
          eq(organizationCustomers.status, 'ACTIVE'),
          eq(customers.status, 'ACTIVE'),
        ),
      ),
  );
  return row.n;
}

/** The limits counted by what is in use, not by a monthly counter. */
type ResourceLimit = Exclude<keyof LicenseLimits, 'transactionsMonthly' | 'assistantTokensMonthly'>;

const RESOURCE_NAMES: Record<ResourceLimit, string> = {
  members: 'members',
  apiKeys: 'active API keys',
  teamMembers: 'Owners and Business Developers',
};

/**
 * Refuses with 402 when adding one more `limit` would go past the license. It locks the license row
 * (FOR UPDATE) before `countInUse` runs, so two adds racing for the last place queue up instead of
 * both getting it. No license, or no limit: allowed. Call it in the transaction that adds.
 */
export async function requireLicenseCapacity(
  tx: DrizzleDb,
  organizationId: string,
  limit: ResourceLimit,
  countInUse: () => Promise<number>,
  now = new Date(),
): Promise<void> {
  // Every caller locks the organization before this, and an upgrade holds it FOR UPDATE, so a check
  // never waits here on a license an upgrade is replacing: it waits on the organization and then
  // reads the new one.
  const license = await withTenant(tx, organizationId, async (inner) => {
    const [row] = await inner
      .select()
      .from(licenses)
      .where(and(eq(licenses.organizationId, organizationId), lte(licenses.startsAt, now), notReplaced))
      .orderBy(desc(licenses.startsAt), desc(licenses.createdAt))
      .limit(1)
      .for('update');
    return row;
  });
  const allowed = license?.entitlements.limits[limit];
  if (!license || allowed === null || allowed === undefined) return;
  const inUse = await countInUse();
  if (inUse < allowed) return;
  throw new LicenseLimitError(
    {
      code: 'LICENSE_LIMIT_REACHED',
      limit,
      used: inUse,
      allowed,
      message: `The ${license.planName} license allows ${allowed} ${RESOURCE_NAMES[limit]}, and all of them are in use. Upgrade the license to add more.`,
    },
    organizationId,
  );
}

/**
 * Whether the organization is giving its customers notice before closing (`closes_at` is set). Read on
 * the server's own role, so it works inside a tenant's RLS block too.
 */
export async function isClosing(tx: DrizzleDb, organizationId: string): Promise<boolean> {
  const [org] = await asOwnRole(tx, (own) =>
    own.select({ closesAt: organizations.closesAt }).from(organizations).where(eq(organizations.id, organizationId)),
  );
  return Boolean(org?.closesAt);
}

/**
 * Counts one accepted transaction (an earn, a POS redeem or a paid voucher claim) against the
 * license month, in the caller's transaction, so a rollback gives it back. `acceptedAt` is the
 * transaction's own `created_at`, the clock `releaseLicenseTransaction` uses too, so a failure at a
 * month's edge gives the count back to the month that took it. One conditional update
 * takes it only below 110% of the limit: concurrent accepts queue on the counter's row and can't
 * overshoot. Crossing 80% or 100% records `license.usage_threshold`, once each per month. An
 * EXPIRED license (past its grace period) refuses it with 402 `LICENSE_EXPIRED`, unless the
 * organization is closing: it then counts on the license's last month. Call it at the end of the
 * accept, to hold the counter's row as briefly as possible.
 */
export async function takeLicenseTransaction(tx: DrizzleDb, organizationId: string, acceptedAt: Date): Promise<void> {
  const now = acceptedAt;
  const license = await licenseInForce(tx, organizationId, now);
  if (!license) return;
  // Past the grace period only new transactions stop (part 3); confirmations, reversals, balances
  // and vouchers already held never pass through here, so they keep working.
  // A closing organization can't renew, and its customers were given until `closes_at` to spend points.
  if (licenseState(license.endsAt, now) === 'EXPIRED' && !(await isClosing(tx, organizationId))) {
    throw new LicenseLimitError(
      {
        code: 'LICENSE_EXPIRED',
        message: `This organization's ${license.planName} license ended on ${license.endsAt.toISOString().slice(0, 10)} and its grace period is over, so new transactions are refused. Renew the license to accept them again.`,
      },
      organizationId,
    );
  }
  const limit = license.entitlements.limits.transactionsMonthly;
  const period = licensePeriod(license.startsAt, license.endsAt, now);
  await withTenant(tx, organizationId, async (inner) => {
    await inner
      .insert(licenseUsage)
      .values({ organizationId, licenseId: license.id, periodStart: period.start, periodEnd: period.end })
      .onConflictDoNothing({ target: [licenseUsage.licenseId, licenseUsage.periodStart] });
    const where = and(eq(licenseUsage.licenseId, license.id), eq(licenseUsage.periodStart, period.start));
    const hardLimit = limit === null ? null : transactionHardLimit(limit);
    const [taken] = await inner
      .update(licenseUsage)
      .set({ transactions: sql`${licenseUsage.transactions} + 1`, updatedAt: now })
      .where(hardLimit === null ? where : and(where, sql`${licenseUsage.transactions} < ${hardLimit}`))
      .returning({ transactions: licenseUsage.transactions });
    if (!taken) {
      throw new LicenseLimitError(
        {
          code: 'LICENSE_LIMIT_REACHED',
          limit: 'transactionsMonthly',
          used: hardLimit!,
          // The plan's limit, as `license.usage_threshold` and `GET …/license` report it; `used` is past
          // it by the 10% a month may go over.
          allowed: limit!,
          message: `This organization has used the ${limit} transactions its ${license.planName} license allows this month, and the 10% beyond (${hardLimit}). Upgrade or renew the license to accept more.`,
        },
        organizationId,
      );
    }
    if (limit === null) return;
    for (const threshold of LICENSE_USAGE_THRESHOLDS) {
      if (taken.transactions < Math.ceil((limit * threshold) / 100)) continue;
      const column = threshold === 80 ? licenseUsage.warned80At : licenseUsage.warned100At;
      const [first] = await inner
        .update(licenseUsage)
        .set(threshold === 80 ? { warned80At: now } : { warned100At: now })
        .where(and(where, isNull(column)))
        .returning({ id: licenseUsage.id });
      if (!first) continue;
      await recordEvent(inner, {
        organizationId,
        type: 'license.usage_threshold',
        payload: {
          limit: 'transactionsMonthly',
          threshold,
          used: taken.transactions,
          allowed: limit,
          periodStart: period.start.toISOString(),
          periodEnd: period.end.toISOString(),
        },
      });
    }
  });
}

/**
 * Gives back the count of a transaction that ended FAILED, in the license month it was accepted in
 * (`acceptedAt` is its `created_at`). A month that counted nothing is left alone.
 */
export async function releaseLicenseTransaction(
  tx: DrizzleDb,
  organizationId: string,
  acceptedAt: Date,
): Promise<void> {
  const license = await licenseInForce(tx, organizationId, acceptedAt);
  if (!license) return;
  const period = licensePeriod(license.startsAt, license.endsAt, acceptedAt);
  await withTenant(tx, organizationId, (inner) =>
    inner
      .update(licenseUsage)
      .set({ transactions: sql`${licenseUsage.transactions} - 1`, updatedAt: new Date() })
      .where(
        and(
          eq(licenseUsage.licenseId, license.id),
          eq(licenseUsage.periodStart, period.start),
          gt(licenseUsage.transactions, 0),
        ),
      ),
  );
}

/** AI assistant tokens counted in one license month. Run inside the organization's tenant. */
export async function licenseAssistantTokensUsed(
  tx: DrizzleDb,
  license: Pick<License, 'id'>,
  periodStart: Date,
): Promise<number> {
  const [row] = await tx
    .select({ tokens: licenseUsage.assistantTokens })
    .from(licenseUsage)
    .where(and(eq(licenseUsage.licenseId, license.id), eq(licenseUsage.periodStart, periodStart)));
  return Number(row?.tokens ?? 0);
}

/**
 * Refuses a new assistant question with 402 once the license month's AI tokens have reached
 * `assistantTokensMonthly` (2026-12-20). The turn under way when it is reached finishes, so the count
 * can end past the limit by one turn, which the tool-call cap and `max_tokens` keep small. No
 * license, or no limit: allowed. Not counted as a refusal: the console says so before anyone asks.
 */
export async function requireAssistantTokens(tx: DrizzleDb, organizationId: string, now = new Date()): Promise<void> {
  const license = await licenseInForce(tx, organizationId, now);
  const limit = license?.entitlements.limits.assistantTokensMonthly ?? null;
  if (!license || limit === null) return;
  const period = licensePeriod(license.startsAt, license.endsAt, now);
  const used = await withTenant(tx, organizationId, (inner) =>
    licenseAssistantTokensUsed(inner, license, period.start),
  );
  if (used < limit) return;
  throw new LicenseLimitError({
    code: 'LICENSE_LIMIT_REACHED',
    limit: 'assistantTokensMonthly',
    used,
    allowed: limit,
    message: `This organization has used the ${limit} AI assistant tokens its ${license.planName} license allows this month. The assistant works again from ${period.end.toISOString().slice(0, 10)}, or upgrade the license.`,
  });
}

/**
 * Adds a finished turn's AI tokens to the license month it ran in, and sends
 * `license.usage_threshold` the first time the month reaches 80% and 100% of the limit. No license:
 * nothing is counted.
 */
export async function addAssistantTokens(
  tx: DrizzleDb,
  organizationId: string,
  tokens: number,
  at: Date,
): Promise<void> {
  if (tokens <= 0) return;
  const license = await licenseInForce(tx, organizationId, at);
  if (!license) return;
  const limit = license.entitlements.limits.assistantTokensMonthly ?? null;
  const period = licensePeriod(license.startsAt, license.endsAt, at);
  await withTenant(tx, organizationId, async (inner) => {
    await inner
      .insert(licenseUsage)
      .values({ organizationId, licenseId: license.id, periodStart: period.start, periodEnd: period.end })
      .onConflictDoNothing({ target: [licenseUsage.licenseId, licenseUsage.periodStart] });
    const where = and(eq(licenseUsage.licenseId, license.id), eq(licenseUsage.periodStart, period.start));
    const [added] = await inner
      .update(licenseUsage)
      .set({ assistantTokens: sql`${licenseUsage.assistantTokens} + ${tokens}`, updatedAt: at })
      .where(where)
      .returning({ tokens: licenseUsage.assistantTokens });
    if (limit === null) return;
    const used = Number(added.tokens);
    for (const threshold of LICENSE_USAGE_THRESHOLDS) {
      if (used < Math.ceil((limit * threshold) / 100)) continue;
      const column = threshold === 80 ? licenseUsage.assistantWarned80At : licenseUsage.assistantWarned100At;
      const [first] = await inner
        .update(licenseUsage)
        .set(threshold === 80 ? { assistantWarned80At: at } : { assistantWarned100At: at })
        .where(and(where, isNull(column)))
        .returning({ id: licenseUsage.id });
      if (!first) continue;
      await recordEvent(inner, {
        organizationId,
        type: 'license.usage_threshold',
        payload: {
          limit: 'assistantTokensMonthly',
          threshold,
          used,
          allowed: limit,
          periodStart: period.start.toISOString(),
          periodEnd: period.end.toISOString(),
        },
      });
    }
  });
}

/** This license month's counted transactions (0 before the first one). */
export async function licenseTransactionsUsed(
  db: DrizzleDb,
  organizationId: string,
  license: Pick<License, 'id'>,
  periodStart: Date,
): Promise<number> {
  return withTenant(db, organizationId, async (tx) => {
    const [row] = await tx
      .select({ transactions: licenseUsage.transactions })
      .from(licenseUsage)
      .where(and(eq(licenseUsage.licenseId, license.id), eq(licenseUsage.periodStart, periodStart)));
    return row?.transactions ?? 0;
  });
}
