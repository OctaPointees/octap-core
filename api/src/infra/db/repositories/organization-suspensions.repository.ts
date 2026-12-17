import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, count, countDistinct, eq, gt, gte, inArray, isNull, or, sql, sum, type SQL } from 'drizzle-orm';
import type {
  OrganizationSuspendResult,
  OrganizationSuspensionImpact,
  OrganizationSuspensionReason,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import { apiCredentials, organizations } from '../schema/organizations.schema.js';
import { organizationCustomers } from '../schema/members.schema.js';
import { creditOwnerships, loyaltyTransactions } from '../schema/credits.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { campaigns } from '../schema/campaigns.schema.js';
import { licenseOrders } from '../schema/licensing.schema.js';
import { webhookEndpoints } from '../schema/webhooks.schema.js';
import { programs } from '../schema/programs.schema.js';
import { ConsoleConflictError, ConsoleNotFoundError } from './console-organizations.repository.js';
import { pauseClosure, resumeClosure } from './organization-closures.repository.js';
import { requireSystemAdmin } from './console-access.js';
import { recordChangeRequestAudit, recordPlatformRead } from './audit.repository.js';
import { recordEvent, recordInternalEvent } from './events.repository.js';
import { licenseInForce } from './license-enforcement.js';
import { queueEmail, type NewOutboundEmail } from './outbound-emails.repository.js';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type Organization = typeof organizations.$inferSelect;

/**
 * What the organization reads as the reason of a suspension or reinstatement OctaP decided
 * (OCT-439) when the System Admin wrote no notice. The System Admin's own reason stays in the
 * payload's `internalReason`, and the reason code in `reasonCode`: only the platform routes return
 * them.
 */
export const SUSPENDED_BY_OCTAP = 'Suspended by OctaP';
export const REINSTATED_BY_OCTAP = 'Reinstated by OctaP';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Where a business writes when it thinks a suspension is a mistake; null when not set. */
export const supportEmail = (): string | null => process.env.OCTAP_SUPPORT_EMAIL?.trim() || null;

/** What an email to an Owner about a suspension says: when, the notice, whom to write. Never why. */
export interface SuspensionEmailContext {
  kind: 'SCHEDULED' | 'SUSPENDED' | 'CANCELLED' | 'REINSTATED';
  organizationId: string;
  organizationName: string;
  /** The Owner's sign-in email. */
  to: string;
  /** When it takes or took effect (ISO): scheduled and suspended only. */
  effectiveAt: string | null;
  notice: string | null;
  contactEmail: string | null;
}

/**
 * Builds the queued email (`OutboundEmailsService.compose`), or null when email isn't set up: then
 * the console and webhooks still tell the team.
 */
export type ComposeSuspensionEmail = ((context: SuspensionEmailContext) => NewOutboundEmail) | null;

/** What a scheduled suspension keeps in its request's payload. */
interface SuspensionPayload {
  reasonCode?: OrganizationSuspensionReason;
  notice?: string | null;
  /** When it takes, or took, effect (ISO). Absent on a suspension a System Admin reviewed. */
  effectiveAt?: string;
  /** When it took effect (ISO); null while it waits. */
  appliedAt?: string | null;
}

/**
 * A suspension OctaP scheduled that hasn't taken effect: an approved SUSPEND request with an
 * `effectiveAt` and no `appliedAt` yet.
 */
export const scheduledSuspensions = (...more: SQL[]) =>
  and(
    eq(organizationChangeRequests.requestType, 'SUSPEND'),
    eq(organizationChangeRequests.status, 'APPROVED'),
    sql`${organizationChangeRequests.payload}->>'effectiveAt' is not null`,
    sql`${organizationChangeRequests.payload}->>'appliedAt' is null`,
    ...more,
  );

/**
 * Cancels the suspension still scheduled for `orgId`, if any, in the caller's transaction, with an
 * `organization.suspension_cancelled` event, so a stale schedule never suspends the organization
 * later without a new decision. `why` is OctaP's own (`cancelReason`), never shown to the team.
 * Returns the cancelled request's id, or null when none was scheduled.
 */
export async function cancelScheduledSuspension(tx: Tx, orgId: string, why: string): Promise<string | null> {
  const [row] = await tx
    .update(organizationChangeRequests)
    .set({
      status: 'CANCELLED',
      reviewedAt: new Date(),
      payload: sql`${organizationChangeRequests.payload} || ${JSON.stringify({ cancelReason: why })}::jsonb`,
    })
    .where(scheduledSuspensions(eq(organizationChangeRequests.organizationId, orgId)))
    .returning({ id: organizationChangeRequests.id });
  if (!row) return null;
  await recordEvent(
    tx,
    { organizationId: orgId, type: 'organization.suspension_cancelled', payload: { changeRequestId: row.id } },
    { audit: 'always' },
  );
  return row.id;
}

/**
 * What the organization runs today, for a System Admin weighing a suspension and for Owners weighing a
 * closing (#19): customers and their activity, points held and their worth, live and held vouchers,
 * active campaigns, open license orders, live API keys and webhook endpoints. Only ACTIVE customers
 * count: activity is a transaction they started (an earn or a redemption), and a voucher is live while
 * ACTIVE and not past its end.
 */
export async function impactFigures(
  tx: Tx,
  org: Organization,
  now: Date,
): Promise<Omit<OrganizationSuspensionImpact, 'scheduledSuspension'>> {
  const one = async <T>(query: Promise<T[]>): Promise<T> => (await query)[0];
  const members = and(eq(organizationCustomers.organizationId, org.id), eq(organizationCustomers.status, 'ACTIVE'));
  const customers = await one(tx.select({ total: count() }).from(organizationCustomers).where(members));
  const active = await one(
    tx
      .select({ active: countDistinct(loyaltyTransactions.organizationCustomerId) })
      .from(loyaltyTransactions)
      .innerJoin(organizationCustomers, eq(organizationCustomers.id, loyaltyTransactions.organizationCustomerId))
      .where(
        and(
          members,
          eq(loyaltyTransactions.organizationId, org.id),
          inArray(loyaltyTransactions.transactionType, ['EARN', 'REDEEM']),
          gte(loyaltyTransactions.createdAt, new Date(now.getTime() - 30 * DAY_MS)),
        ),
      ),
  );
  const points = await one(
    tx
      .select({ held: sum(creditOwnerships.confirmedBalance).mapWith(Number) })
      .from(creditOwnerships)
      .innerJoin(organizationCustomers, eq(organizationCustomers.id, creditOwnerships.organizationCustomerId))
      .where(members),
  );
  const program = await one(
    tx.select({ pointValueVnd: programs.pointValueVnd }).from(programs).where(eq(programs.organizationId, org.id)),
  );
  const live = await one(
    tx
      .select({ live: count() })
      .from(vouchers)
      .where(
        and(
          eq(vouchers.organizationId, org.id),
          eq(vouchers.status, 'ACTIVE'),
          or(isNull(vouchers.expiresAt), gt(vouchers.expiresAt, now)),
        ),
      ),
  );
  const held = await one(
    tx
      .select({ held: count() })
      .from(voucherOwnerships)
      .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
      .where(
        and(
          eq(vouchers.organizationId, org.id),
          inArray(voucherOwnerships.status, ['AVAILABLE', 'RESERVED']),
          or(isNull(voucherOwnerships.expiresAt), gt(voucherOwnerships.expiresAt, now)),
        ),
      ),
  );
  const activeCampaigns = await one(
    tx
      .select({ active: count() })
      .from(campaigns)
      .where(and(eq(campaigns.organizationId, org.id), eq(campaigns.status, 'ACTIVE'))),
  );
  const orders = await one(
    tx
      .select({ open: count(), amount: sum(licenseOrders.amountVnd).mapWith(Number) })
      .from(licenseOrders)
      .where(
        and(
          eq(licenseOrders.organizationId, org.id),
          eq(licenseOrders.status, 'PENDING'),
          gt(licenseOrders.expiresAt, now),
        ),
      ),
  );
  const license = await licenseInForce(tx, org.id, now);
  const keys = await one(
    tx
      .select({ active: count() })
      .from(apiCredentials)
      .where(
        and(
          eq(apiCredentials.organizationId, org.id),
          eq(apiCredentials.status, 'ACTIVE'),
          or(isNull(apiCredentials.expiresAt), gt(apiCredentials.expiresAt, now)),
        ),
      ),
  );
  const endpoints = await one(
    tx
      .select({ active: count() })
      .from(webhookEndpoints)
      .where(and(eq(webhookEndpoints.organizationId, org.id), eq(webhookEndpoints.status, 'ACTIVE'))),
  );
  const heldPoints = points?.held ?? 0;
  return {
    organizationId: org.id,
    name: org.name,
    status: org.status,
    customers: { total: customers.total, activeLast30Days: active.active },
    points: { held: heldPoints, valueVnd: program ? heldPoints * program.pointValueVnd : 0 },
    vouchers: { live: live.live, heldUnused: held.held },
    campaigns: { active: activeCampaigns.active },
    money: {
      openLicenseOrders: orders.open,
      openLicenseOrdersVnd: orders.amount ?? 0,
      licenseEndsAt: license && license.endsAt > now ? license.endsAt.toISOString() : null,
    },
    integrations: { activeApiKeys: keys.active, activeWebhookEndpoints: endpoints.active },
  };
}

/**
 * OctaP suspending an organization (OCT-439): with notice, so its team knows when and can write in
 * first, or at once for fraud, a security incident or a legal request. Each is a SUSPEND request
 * already approved by the System Admin, so it reads like every other status change. The team sees
 * the notice (or "Suspended by OctaP") and the date; why OctaP decided it stays internal.
 */
@Injectable()
export class OrganizationSuspensionsRepository {
  private readonly logger = new Logger(OrganizationSuspensionsRepository.name);

  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Schedules a suspension `noticeDays` from now, or applies it at once with 0. One still scheduled is
   * replaced (cancelled), so the latest decision is the one that happens.
   */
  suspend(
    actor: string,
    orgId: string,
    input: { reasonCode: OrganizationSuspensionReason; reason: string; notice: string | null; noticeDays: number },
    compose: ComposeSuspensionEmail = null,
  ): Promise<OrganizationSuspendResult> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, actor);
      const org = await this.lockOrganization(tx, orgId);
      if (org.status !== 'ACTIVE') throw new ConsoleConflictError('Only an active organization can be suspended');
      const now = new Date();
      await cancelScheduledSuspension(tx, orgId, 'Replaced by a new suspension');
      const atOnce = input.noticeDays === 0;
      const effectiveAt = atOnce ? now : new Date(now.getTime() + input.noticeDays * DAY_MS);
      const teamReason = input.notice ?? SUSPENDED_BY_OCTAP;
      const [row] = await tx
        .insert(organizationChangeRequests)
        .values({
          organizationId: orgId,
          requestedById: actor,
          requestType: 'SUSPEND',
          payload: {
            reasonCode: input.reasonCode,
            notice: input.notice,
            effectiveAt: effectiveAt.toISOString(),
            appliedAt: atOnce ? now.toISOString() : null,
            expectedStatus: org.status,
            requestedReason: teamReason,
            internalReason: input.reason,
          },
          reason: teamReason,
          status: 'APPROVED',
          reviewedById: actor,
          reviewedAt: now,
        })
        .returning();
      await this.recordDecision(tx, orgId, row.id, 'SUSPEND', teamReason);
      if (atOnce) await this.applySuspension(tx, org, row.id, now, input.notice, compose);
      else {
        await this.emailOwners(tx, org, compose, {
          kind: 'SCHEDULED',
          effectiveAt: effectiveAt.toISOString(),
          notice: input.notice,
        });
        await recordEvent(tx, {
          organizationId: orgId,
          type: 'organization.suspension_scheduled',
          payload: {
            changeRequestId: row.id,
            effectiveAt: effectiveAt.toISOString(),
            notice: input.notice,
            contactEmail: supportEmail(),
          },
        });
      }
      return {
        organizationId: orgId,
        status: atOnce ? 'SUSPENDED' : 'ACTIVE',
        changeRequestId: row.id,
        effectiveAt: effectiveAt.toISOString(),
      };
    });
  }

  /** Cancels the suspension still scheduled; a 409 when there is none. */
  cancelScheduled(actor: string, orgId: string, reason: string, compose: ComposeSuspensionEmail = null) {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, actor);
      const org = await this.lockOrganization(tx, orgId);
      const id = await cancelScheduledSuspension(tx, orgId, reason);
      if (!id) throw new ConsoleConflictError('No suspension is scheduled for this organization');
      await this.emailOwners(tx, org, compose, { kind: 'CANCELLED', effectiveAt: null, notice: null });
      return { organizationId: orgId, status: 'ACTIVE' as const, changeRequestId: id };
    });
  }

  /** Lifts a suspension at once. The team reads "Reinstated by OctaP". */
  reinstate(actor: string, orgId: string, reason: string, compose: ComposeSuspensionEmail = null) {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, actor);
      const org = await this.lockOrganization(tx, orgId);
      if (org.status !== 'SUSPENDED') throw new ConsoleConflictError('Only a suspended organization can be reinstated');
      const now = new Date();
      // A schedule left from before this suspension would suspend it again later: it goes.
      await cancelScheduledSuspension(tx, orgId, 'Reinstated');
      const [row] = await tx
        .insert(organizationChangeRequests)
        .values({
          organizationId: orgId,
          requestedById: actor,
          requestType: 'REINSTATE',
          payload: { expectedStatus: org.status, requestedReason: REINSTATED_BY_OCTAP, internalReason: reason },
          reason: REINSTATED_BY_OCTAP,
          status: 'APPROVED',
          reviewedById: actor,
          reviewedAt: now,
        })
        .returning();
      await tx.update(organizations).set({ status: 'ACTIVE', updatedAt: now }).where(eq(organizations.id, orgId));
      // A closing paused by the suspension moves later by the days it lasted (#19).
      await resumeClosure(tx, orgId, now);
      await this.recordDecision(tx, orgId, row.id, 'REINSTATE', REINSTATED_BY_OCTAP);
      await this.emailOwners(tx, org, compose, { kind: 'REINSTATED', effectiveAt: null, notice: null });
      await recordEvent(tx, {
        organizationId: orgId,
        type: 'organization.reinstated',
        payload: { changeRequestId: row.id },
      });
      return {
        organizationId: orgId,
        status: 'ACTIVE' as const,
        changeRequestId: row.id,
        changedAt: now.toISOString(),
      };
    });
  }

  /**
   * Applies every scheduled suspension whose notice has run out (the worker). Each in its own
   * transaction, so one that fails leaves the others. One whose organization is no longer active (a
   * System Admin suspended or archived it another way meanwhile) is cancelled instead. Returns how
   * many organizations it suspended.
   */
  async applyDue(now = new Date(), compose: ComposeSuspensionEmail = null): Promise<number> {
    const due = await this.db
      .select({ id: organizationChangeRequests.id, organizationId: organizationChangeRequests.organizationId })
      .from(organizationChangeRequests)
      .where(
        scheduledSuspensions(
          sql`(${organizationChangeRequests.payload}->>'effectiveAt')::timestamptz <= ${now.toISOString()}::timestamptz`,
        ),
      );
    let applied = 0;
    for (const { id, organizationId } of due) {
      if (!organizationId) continue;
      try {
        if (await this.applyOne(id, organizationId, now, compose)) applied += 1;
      } catch (error) {
        this.logger.error(`suspension ${id} not applied: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return applied;
  }

  private applyOne(id: string, organizationId: string, now: Date, compose: ComposeSuspensionEmail): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const org = await this.lockOrganization(tx, organizationId);
      // Locked after the organization, as every other writer does; still scheduled?
      const [request] = await tx
        .select({ payload: organizationChangeRequests.payload })
        .from(organizationChangeRequests)
        .where(scheduledSuspensions(eq(organizationChangeRequests.id, id)))
        .for('update');
      if (!request) return false;
      if (org.status !== 'ACTIVE') {
        await cancelScheduledSuspension(tx, organizationId, 'Organization no longer active when due');
        return false;
      }
      const payload = request.payload as SuspensionPayload;
      await tx
        .update(organizationChangeRequests)
        .set({ payload: { ...payload, appliedAt: now.toISOString() } })
        .where(eq(organizationChangeRequests.id, id));
      await this.applySuspension(tx, org, id, now, payload.notice ?? null, compose, { audit: 'always' });
      return true;
    });
  }

  private async applySuspension(
    tx: Tx,
    org: Organization,
    changeRequestId: string,
    now: Date,
    notice: string | null,
    compose: ComposeSuspensionEmail,
    options: { audit?: 'always' } = {},
  ) {
    const orgId = org.id;
    await tx.update(organizations).set({ status: 'SUSPENDED', updatedAt: now }).where(eq(organizations.id, orgId));
    // A closing in its notice waits while the customers can only look (#19).
    await pauseClosure(tx, orgId, now);
    await this.emailOwners(tx, org, compose, { kind: 'SUSPENDED', effectiveAt: now.toISOString(), notice });
    await recordEvent(
      tx,
      {
        organizationId: orgId,
        type: 'organization.suspended',
        payload: { changeRequestId, suspendedAt: now.toISOString(), notice, contactEmail: supportEmail() },
      },
      options,
    );
  }

  private async recordDecision(
    tx: Tx,
    orgId: string,
    changeRequestId: string,
    requestType: 'SUSPEND' | 'REINSTATE',
    teamReason: string,
  ) {
    for (const outcome of ['proposed', 'approved'] as const)
      await recordChangeRequestAudit(tx, {
        organizationId: orgId,
        changeRequestId,
        requestType,
        outcome,
        reason: teamReason,
      });
    await recordInternalEvent(tx, {
      organizationId: orgId,
      type: 'organization.change_request.decided',
      payload: { changeRequestId, requestType, outcome: 'APPROVED', reason: teamReason },
    });
  }

  /**
   * One email to each active Owner, queued in the change's transaction, so it goes out exactly when
   * the change commits. The email worker sends it, with retries.
   */
  private async emailOwners(
    tx: Tx,
    org: Organization,
    compose: ComposeSuspensionEmail,
    about: Pick<SuspensionEmailContext, 'kind' | 'effectiveAt' | 'notice'>,
  ) {
    if (!compose) return;
    const owners = await tx
      .select({ email: systemUsers.email })
      .from(organizationMemberships)
      .innerJoin(systemUsers, eq(systemUsers.id, organizationMemberships.systemUserId))
      .where(
        and(
          eq(organizationMemberships.organizationId, org.id),
          eq(organizationMemberships.role, 'OWNER'),
          eq(organizationMemberships.status, 'ACTIVE'),
        ),
      );
    for (const owner of owners)
      await queueEmail(
        tx,
        compose({
          ...about,
          organizationId: org.id,
          organizationName: org.name,
          to: owner.email,
          contactEmail: supportEmail(),
        }),
      );
  }

  private async lockOrganization(tx: Tx, orgId: string): Promise<Organization> {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).for('update');
    if (!org) throw new ConsoleNotFoundError('Organization not found');
    return org;
  }

  /**
   * What suspending the organization would stop, for a System Admin to weigh first. A System Admin
   * reading one organization's figures is recorded in its audit log (`platform.suspension_impact.read`),
   * in the same transaction, like every platform read of one organization. Only ACTIVE customers count:
   * activity is a transaction they started (an earn or a redemption), and a voucher is live while
   * ACTIVE and not past its end.
   */
  impact(actor: string, orgId: string, now = new Date()): Promise<OrganizationSuspensionImpact> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, actor);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId));
      if (!org) throw new ConsoleNotFoundError('Organization not found');
      await recordPlatformRead(tx as unknown as DrizzleDb, orgId, 'platform.suspension_impact.read', {
        view: 'suspension_impact',
      });
      const figures = await impactFigures(tx, org, now);
      const [scheduled] = await tx
        .select({ id: organizationChangeRequests.id, payload: organizationChangeRequests.payload })
        .from(organizationChangeRequests)
        .where(scheduledSuspensions(eq(organizationChangeRequests.organizationId, orgId)));
      return {
        ...figures,
        scheduledSuspension: scheduled
          ? { changeRequestId: scheduled.id, effectiveAt: (scheduled.payload as SuspensionPayload).effectiveAt! }
          : null,
      };
    });
  }
}
