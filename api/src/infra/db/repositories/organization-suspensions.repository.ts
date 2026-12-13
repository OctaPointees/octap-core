import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, count, countDistinct, eq, gt, gte, inArray, isNull, or, sql, sum, type SQL } from 'drizzle-orm';
import type {
  OrganizationSuspendResult,
  OrganizationSuspensionImpact,
  OrganizationSuspensionReason,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests } from '../schema/auth.schema.js';
import { apiCredentials, organizations } from '../schema/organizations.schema.js';
import { organizationCustomers } from '../schema/members.schema.js';
import { creditOwnerships, loyaltyTransactions } from '../schema/credits.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { campaigns } from '../schema/campaigns.schema.js';
import { licenseOrders } from '../schema/licensing.schema.js';
import { webhookEndpoints } from '../schema/webhooks.schema.js';
import { programs } from '../schema/programs.schema.js';
import { ConsoleConflictError, ConsoleNotFoundError } from './console-organizations.repository.js';
import { requireSystemAdmin } from './console-access.js';
import { recordChangeRequestAudit } from './audit.repository.js';
import { recordEvent, recordInternalEvent } from './events.repository.js';
import { licenseInForce } from './license-enforcement.js';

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
  ): Promise<OrganizationSuspendResult> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, actor);
      const org = await this.lockOrganization(tx, orgId);
      if (org.status !== 'ACTIVE') throw new ConsoleConflictError('Only an active organization can be suspended');
      const now = new Date();
      await tx
        .update(organizationChangeRequests)
        .set({ status: 'CANCELLED', reviewedAt: now })
        .where(scheduledSuspensions(eq(organizationChangeRequests.organizationId, orgId)));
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
      if (atOnce) await this.applySuspension(tx, orgId, row.id, now, input.notice);
      else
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
      return {
        organizationId: orgId,
        status: atOnce ? 'SUSPENDED' : 'ACTIVE',
        changeRequestId: row.id,
        effectiveAt: effectiveAt.toISOString(),
      };
    });
  }

  /** Cancels the suspension still scheduled; a 409 when there is none. */
  cancelScheduled(actor: string, orgId: string, reason: string) {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, actor);
      await this.lockOrganization(tx, orgId);
      const [row] = await tx
        .update(organizationChangeRequests)
        .set({
          status: 'CANCELLED',
          reviewedAt: new Date(),
          payload: sql`${organizationChangeRequests.payload} || ${JSON.stringify({ cancelReason: reason })}::jsonb`,
        })
        .where(scheduledSuspensions(eq(organizationChangeRequests.organizationId, orgId)))
        .returning({ id: organizationChangeRequests.id });
      if (!row) throw new ConsoleConflictError('No suspension is scheduled for this organization');
      await recordEvent(tx, {
        organizationId: orgId,
        type: 'organization.suspension_cancelled',
        payload: { changeRequestId: row.id },
      });
      return { organizationId: orgId, status: 'ACTIVE' as const, changeRequestId: row.id };
    });
  }

  /** Lifts a suspension at once. The team reads "Reinstated by OctaP". */
  reinstate(actor: string, orgId: string, reason: string) {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, actor);
      const org = await this.lockOrganization(tx, orgId);
      if (org.status !== 'SUSPENDED') throw new ConsoleConflictError('Only a suspended organization can be reinstated');
      const now = new Date();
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
      await this.recordDecision(tx, orgId, row.id, 'REINSTATE', REINSTATED_BY_OCTAP);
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
  async applyDue(now = new Date()): Promise<number> {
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
        if (await this.applyOne(id, organizationId, now)) applied += 1;
      } catch (error) {
        this.logger.error(`suspension ${id} not applied: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return applied;
  }

  private applyOne(id: string, organizationId: string, now: Date): Promise<boolean> {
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
        await tx
          .update(organizationChangeRequests)
          .set({ status: 'CANCELLED', reviewedAt: now })
          .where(eq(organizationChangeRequests.id, id));
        return false;
      }
      const payload = request.payload as SuspensionPayload;
      await tx
        .update(organizationChangeRequests)
        .set({ payload: { ...payload, appliedAt: now.toISOString() } })
        .where(eq(organizationChangeRequests.id, id));
      await this.applySuspension(tx, organizationId, id, now, payload.notice ?? null, { audit: 'always' });
      return true;
    });
  }

  private async applySuspension(
    tx: Tx,
    orgId: string,
    changeRequestId: string,
    now: Date,
    notice: string | null,
    options: { audit?: 'always' } = {},
  ) {
    await tx.update(organizations).set({ status: 'SUSPENDED', updatedAt: now }).where(eq(organizations.id, orgId));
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

  private async lockOrganization(tx: Tx, orgId: string): Promise<Organization> {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).for('update');
    if (!org) throw new ConsoleNotFoundError('Organization not found');
    return org;
  }

  /** The suspensions scheduled for these organizations, by organization. */
  async scheduledFor(organizationIds: string[]): Promise<Map<string, { effectiveAt: string; notice: string | null }>> {
    const scheduled = new Map<string, { effectiveAt: string; notice: string | null }>();
    if (organizationIds.length === 0) return scheduled;
    const rows = await this.db
      .select({
        organizationId: organizationChangeRequests.organizationId,
        payload: organizationChangeRequests.payload,
      })
      .from(organizationChangeRequests)
      .where(scheduledSuspensions(inArray(organizationChangeRequests.organizationId, organizationIds)));
    for (const row of rows) {
      const payload = row.payload as SuspensionPayload;
      if (row.organizationId && payload.effectiveAt)
        scheduled.set(row.organizationId, { effectiveAt: payload.effectiveAt, notice: payload.notice ?? null });
    }
    return scheduled;
  }

  /** What suspending the organization would stop, for a System Admin to weigh first. */
  impact(actor: string, orgId: string, now = new Date()): Promise<OrganizationSuspensionImpact> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, actor);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId));
      if (!org) throw new ConsoleNotFoundError('Organization not found');
      const one = async <T>(query: Promise<T[]>): Promise<T> => (await query)[0];
      const members = and(eq(organizationCustomers.organizationId, orgId), eq(organizationCustomers.status, 'ACTIVE'));
      const customers = await one(tx.select({ total: count() }).from(organizationCustomers).where(members));
      const active = await one(
        tx
          .select({ active: countDistinct(loyaltyTransactions.organizationCustomerId) })
          .from(loyaltyTransactions)
          .where(
            and(
              eq(loyaltyTransactions.organizationId, orgId),
              gte(loyaltyTransactions.createdAt, new Date(now.getTime() - 30 * DAY_MS)),
            ),
          ),
      );
      const points = await one(
        tx
          .select({ held: sum(creditOwnerships.confirmedBalance).mapWith(Number) })
          .from(creditOwnerships)
          .innerJoin(organizationCustomers, eq(organizationCustomers.id, creditOwnerships.organizationCustomerId))
          .where(eq(organizationCustomers.organizationId, orgId)),
      );
      const program = await one(
        tx.select({ pointValueVnd: programs.pointValueVnd }).from(programs).where(eq(programs.organizationId, orgId)),
      );
      const live = await one(
        tx
          .select({ live: count() })
          .from(vouchers)
          .where(and(eq(vouchers.organizationId, orgId), eq(vouchers.status, 'ACTIVE'))),
      );
      const held = await one(
        tx
          .select({ held: count() })
          .from(voucherOwnerships)
          .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
          .where(
            and(
              eq(vouchers.organizationId, orgId),
              inArray(voucherOwnerships.status, ['AVAILABLE', 'RESERVED']),
              or(isNull(voucherOwnerships.expiresAt), gt(voucherOwnerships.expiresAt, now)),
            ),
          ),
      );
      const activeCampaigns = await one(
        tx
          .select({ active: count() })
          .from(campaigns)
          .where(and(eq(campaigns.organizationId, orgId), eq(campaigns.status, 'ACTIVE'))),
      );
      const orders = await one(
        tx
          .select({ open: count(), amount: sum(licenseOrders.amountVnd).mapWith(Number) })
          .from(licenseOrders)
          .where(
            and(
              eq(licenseOrders.organizationId, orgId),
              eq(licenseOrders.status, 'PENDING'),
              gt(licenseOrders.expiresAt, now),
            ),
          ),
      );
      const license = await licenseInForce(tx, orgId, now);
      const keys = await one(
        tx
          .select({ active: count() })
          .from(apiCredentials)
          .where(
            and(
              eq(apiCredentials.organizationId, orgId),
              eq(apiCredentials.status, 'ACTIVE'),
              or(isNull(apiCredentials.expiresAt), gt(apiCredentials.expiresAt, now)),
            ),
          ),
      );
      const endpoints = await one(
        tx
          .select({ active: count() })
          .from(webhookEndpoints)
          .where(and(eq(webhookEndpoints.organizationId, orgId), eq(webhookEndpoints.status, 'ACTIVE'))),
      );
      const [scheduled] = await tx
        .select({ id: organizationChangeRequests.id, payload: organizationChangeRequests.payload })
        .from(organizationChangeRequests)
        .where(scheduledSuspensions(eq(organizationChangeRequests.organizationId, orgId)));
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
        scheduledSuspension: scheduled
          ? { changeRequestId: scheduled.id, effectiveAt: (scheduled.payload as SuspensionPayload).effectiveAt! }
          : null,
      };
    });
  }
}
