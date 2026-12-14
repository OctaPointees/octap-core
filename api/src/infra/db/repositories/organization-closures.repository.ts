import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import { ORGANIZATION_CLOSING, ORGANIZATION_CLOSURE_NOTICE_DAYS, type OrganizationClosure } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import {
  invitations,
  organizationChangeRequests,
  organizationMemberships,
  systemUsers,
} from '../schema/auth.schema.js';
import { apiCredentials, organizations } from '../schema/organizations.schema.js';
import { webhookEndpoints } from '../schema/webhooks.schema.js';
import { asOwnRole } from '../rls.js';
import { ConsoleAccessError, ConsoleConflictError, ConsoleNotFoundError } from './console-organizations.repository.js';
import { recordAudit } from './audit.repository.js';
import { recordEvent } from './events.repository.js';
import { cancelScheduledSuspension, impactFigures, supportEmail } from './organization-suspensions.repository.js';
import { queueEmail, type NewOutboundEmail } from './outbound-emails.repository.js';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type Organization = typeof organizations.$inferSelect;

const DAY_MS = 24 * 60 * 60 * 1000;

/** What an email to an Owner about closing says. */
export interface ClosureEmailContext {
  kind: 'SCHEDULED' | 'CANCELLED' | 'CLOSED';
  organizationId: string;
  organizationName: string;
  /** The Owner's sign-in email. */
  to: string;
  /** When it closes or closed (ISO): scheduled and closed only. */
  closesAt: string | null;
  contactEmail: string | null;
}

/** Builds the queued email, or null when email isn't set up: the console and webhooks still tell the team. */
export type ComposeClosureEmail = ((context: ClosureEmailContext) => NewOutboundEmail) | null;

/** What the founder's `DEACTIVATE` request keeps in its payload. */
interface ClosurePayload {
  /** Days of notice after approval; absent on a System Admin's own request, which archives at once. */
  noticeDays?: number;
  /** When it closes (ISO), set at approval. */
  effectiveAt?: string;
  /** When it closed (ISO); null while it waits. */
  appliedAt?: string | null;
}

/** A closing approved and not yet applied: a `DEACTIVATE` request with `effectiveAt` and no `appliedAt`. */
export const scheduledClosures = (...more: SQL[]) =>
  and(
    eq(organizationChangeRequests.requestType, 'DEACTIVATE'),
    eq(organizationChangeRequests.status, 'APPROVED'),
    sql`${organizationChangeRequests.payload}->>'effectiveAt' is not null`,
    sql`${organizationChangeRequests.payload}->>'appliedAt' is null`,
    ...more,
  );

/** A write refused while the organization is closing: 409 `ORGANIZATION_CLOSING`, with the date. */
export class OrganizationClosingError extends HttpException {
  constructor(closesAt: Date) {
    super(
      {
        statusCode: 409,
        code: ORGANIZATION_CLOSING,
        closesAt: closesAt.toISOString(),
        message: `This organization closes on ${closesAt.toISOString().slice(0, 10)}: customers use what they hold until then, but nothing new is earned, created or activated`,
      },
      409,
    );
  }
}

/**
 * Refuses new business while the organization is closing (#19): earns, new vouchers and campaigns, and
 * activating them. Redemptions, voucher use, refunds and reads go on. Reads `closes_at` on the server's
 * own role, so it works inside a tenant's RLS block as well as outside one.
 */
export async function requireNotClosing(tx: DrizzleDb, organizationId: string): Promise<void> {
  const [org] = await asOwnRole(tx, (inner) =>
    inner.select({ closesAt: organizations.closesAt }).from(organizations).where(eq(organizations.id, organizationId)),
  );
  if (org?.closesAt) throw new OrganizationClosingError(org.closesAt);
}

/**
 * At a System Admin's approval of the founder's `DEACTIVATE` request: schedules the closing
 * `noticeDays` ahead, sets `closes_at`, and tells the team (event and email). In the review's
 * transaction, under the organization's lock.
 */
export async function scheduleClosure(
  tx: Tx,
  org: Organization,
  changeRequestId: string,
  payload: Record<string, unknown>,
  noticeDays: number,
  now: Date,
  compose: ComposeClosureEmail,
): Promise<void> {
  const closesAt = new Date(now.getTime() + noticeDays * DAY_MS);
  await tx
    .update(organizationChangeRequests)
    .set({ payload: { ...payload, effectiveAt: closesAt.toISOString(), appliedAt: null } })
    .where(eq(organizationChangeRequests.id, changeRequestId));
  await tx.update(organizations).set({ closesAt, updatedAt: now }).where(eq(organizations.id, org.id));
  await emailOwners(tx, org, compose, { kind: 'SCHEDULED', closesAt: closesAt.toISOString() });
  await recordEvent(tx, {
    organizationId: org.id,
    type: 'organization.closure_scheduled',
    payload: { changeRequestId, closesAt: closesAt.toISOString() },
  });
}

/**
 * Archives the organization for good, in the caller's transaction, under its lock: `ARCHIVED`, its API
 * keys revoked, its webhook endpoints turned off (after `organization.closed` is queued, so it is the
 * last event they get), its pending invitations revoked, its other pending change requests and any
 * scheduled suspension cancelled. Customers keep reading their history in the member portal.
 */
export async function archiveOrganization(
  tx: Tx,
  org: Organization,
  changeRequestId: string,
  now: Date,
  compose: ComposeClosureEmail,
): Promise<void> {
  await cancelScheduledSuspension(tx, org.id, 'Organization archived');
  await tx
    .update(organizations)
    .set({ status: 'ARCHIVED', closesAt: null, updatedAt: now })
    .where(eq(organizations.id, org.id));
  await emailOwners(tx, org, compose, { kind: 'CLOSED', closesAt: now.toISOString() });
  await recordEvent(
    tx,
    {
      organizationId: org.id,
      type: 'organization.closed',
      payload: { changeRequestId, closedAt: now.toISOString() },
    },
    { audit: 'always' },
  );
  const keys = await tx
    .update(apiCredentials)
    .set({ status: 'REVOKED', updatedAt: now })
    .where(and(eq(apiCredentials.organizationId, org.id), eq(apiCredentials.status, 'ACTIVE')))
    .returning({ id: apiCredentials.id });
  const endpoints = await tx
    .update(webhookEndpoints)
    .set({ status: 'DISABLED', updatedAt: now })
    .where(and(eq(webhookEndpoints.organizationId, org.id), eq(webhookEndpoints.status, 'ACTIVE')))
    .returning({ id: webhookEndpoints.id });
  const invites = await tx
    .update(invitations)
    .set({ status: 'REVOKED', updatedAt: now })
    .where(and(eq(invitations.organizationId, org.id), eq(invitations.status, 'PENDING')))
    .returning({ id: invitations.id });
  const requests = await tx
    .update(organizationChangeRequests)
    .set({
      status: 'CANCELLED',
      reviewedAt: now,
      updatedAt: now,
      payload: sql`${organizationChangeRequests.payload} || ${JSON.stringify({ cancelReason: 'Organization archived' })}::jsonb`,
    })
    .where(
      and(
        eq(organizationChangeRequests.organizationId, org.id),
        eq(organizationChangeRequests.status, 'PENDING'),
        ne(organizationChangeRequests.id, changeRequestId),
      ),
    )
    .returning({ id: organizationChangeRequests.id });
  await recordAudit(tx, {
    organizationId: org.id,
    action: 'organization.archived',
    targetType: 'organization',
    targetId: org.id,
    changes: {
      changeRequestId,
      revokedApiKeys: keys.length,
      disabledWebhookEndpoints: endpoints.length,
      revokedInvitations: invites.length,
      cancelledChangeRequests: requests.length,
    },
  });
}

/** One email to each active Owner, queued in the change's transaction. */
async function emailOwners(
  tx: Tx,
  org: Organization,
  compose: ComposeClosureEmail,
  about: Pick<ClosureEmailContext, 'kind' | 'closesAt'>,
): Promise<void> {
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

/**
 * A business closing itself (#19). The founder asks with a `DEACTIVATE` change request (the
 * governance repository); a System Admin approves it, which schedules the closing
 * `ORGANIZATION_CLOSURE_NOTICE_DAYS` ahead; then the worker archives the organization. Here: what the
 * Owners read, the founder withdrawing or cancelling, and the worker's pass.
 */
@Injectable()
export class OrganizationClosuresRepository {
  private readonly logger = new Logger(OrganizationClosuresRepository.name);

  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** Where closing stands and what it would end, for an active Owner of an active organization. */
  view(actor: string, orgId: string, now = new Date()): Promise<OrganizationClosure> {
    return this.db.transaction(async (tx) => {
      await this.requireOwner(tx, actor, orgId, false);
      return this.viewIn(tx, actor, orgId, now);
    });
  }

  /**
   * The founder takes it back: a request still waiting is withdrawn, an approved one cancelled before
   * it closes (`closes_at` cleared, the team told). A 409 when there is neither.
   */
  cancel(actor: string, orgId: string, compose: ComposeClosureEmail = null) {
    return this.db.transaction(async (tx) => {
      const org = await this.requireOwner(tx, actor, orgId, true);
      const request = await this.current(tx, orgId);
      if (!request) throw new ConsoleConflictError('Closing this organization was not requested');
      const now = new Date();
      await tx
        .update(organizationChangeRequests)
        .set({
          status: 'CANCELLED',
          reviewedAt: now,
          updatedAt: now,
          payload: sql`${organizationChangeRequests.payload} || ${JSON.stringify({ cancelReason: 'Withdrawn by the founder' })}::jsonb`,
        })
        .where(eq(organizationChangeRequests.id, request.id));
      await recordAudit(tx, {
        organizationId: orgId,
        action: request.status === 'PENDING' ? 'organization.closure_withdrawn' : 'organization.closure_cancelled',
        targetType: 'organization_change_request',
        targetId: request.id,
        changes: {},
      });
      if (request.status === 'APPROVED') {
        await tx.update(organizations).set({ closesAt: null, updatedAt: now }).where(eq(organizations.id, orgId));
        await emailOwners(tx, org, compose, { kind: 'CANCELLED', closesAt: null });
        await recordEvent(tx, {
          organizationId: orgId,
          type: 'organization.closure_cancelled',
          payload: { changeRequestId: request.id },
        });
      }
      return this.viewIn(tx, actor, orgId, now);
    });
  }

  /**
   * Archives every organization whose closing came due (the worker), each in its own transaction, so
   * one that fails leaves the others. Returns how many it archived.
   */
  async applyDue(now = new Date(), compose: ComposeClosureEmail = null): Promise<number> {
    const due = await this.db
      .select({ id: organizationChangeRequests.id, organizationId: organizationChangeRequests.organizationId })
      .from(organizationChangeRequests)
      .where(
        scheduledClosures(
          sql`(${organizationChangeRequests.payload}->>'effectiveAt')::timestamptz <= ${now.toISOString()}::timestamptz`,
        ),
      );
    let applied = 0;
    for (const { id, organizationId } of due) {
      if (!organizationId) continue;
      try {
        if (await this.applyOne(id, organizationId, now, compose)) applied += 1;
      } catch (error) {
        this.logger.error(`closing ${id} not applied: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return applied;
  }

  private applyOne(id: string, organizationId: string, now: Date, compose: ComposeClosureEmail): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for('update');
      if (!org) return false;
      const [request] = await tx
        .select({ payload: organizationChangeRequests.payload })
        .from(organizationChangeRequests)
        .where(scheduledClosures(eq(organizationChangeRequests.id, id)))
        .for('update');
      if (!request) return false;
      await tx
        .update(organizationChangeRequests)
        .set({ payload: { ...(request.payload as Record<string, unknown>), appliedAt: now.toISOString() } })
        .where(eq(organizationChangeRequests.id, id));
      // Archived another way meanwhile: nothing more to do.
      if (org.status === 'ARCHIVED') return false;
      await archiveOrganization(tx, org, id, now, compose);
      return true;
    });
  }

  private async viewIn(tx: Tx, actor: string, orgId: string, now: Date): Promise<OrganizationClosure> {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId));
    const request = await this.current(tx, orgId);
    const payload = (request?.payload ?? {}) as ClosurePayload;
    return {
      state: !request ? 'NONE' : request.status === 'PENDING' ? 'PENDING' : 'SCHEDULED',
      changeRequestId: request?.id ?? null,
      requestedAt: request?.createdAt.toISOString() ?? null,
      closesAt: request?.status === 'APPROVED' ? (payload.effectiveAt ?? null) : null,
      canRequest: org.foundingOwnerId === actor,
      noticeDays: ORGANIZATION_CLOSURE_NOTICE_DAYS,
      impact: await impactFigures(tx, org, now),
    };
  }

  /** The closing request in play: one waiting for review, or one approved and not yet applied. */
  private async current(tx: Tx, orgId: string) {
    const [request] = await tx
      .select()
      .from(organizationChangeRequests)
      .where(
        and(
          eq(organizationChangeRequests.organizationId, orgId),
          eq(organizationChangeRequests.requestType, 'DEACTIVATE'),
          inArray(organizationChangeRequests.status, ['PENDING', 'APPROVED']),
          sql`${organizationChangeRequests.payload}->>'appliedAt' is null`,
          // A System Admin's own approved request archived at once and has no date.
          sql`(${organizationChangeRequests.status} = 'PENDING' or ${organizationChangeRequests.payload}->>'effectiveAt' is not null)`,
        ),
      )
      .orderBy(sql`${organizationChangeRequests.createdAt} desc`)
      .limit(1);
    return request;
  }

  /** An active Owner of an active organization; with `founder`, only the Owner who created it. */
  private async requireOwner(tx: Tx, actor: string, orgId: string, founder: boolean): Promise<Organization> {
    const query = tx.select().from(organizations).where(eq(organizations.id, orgId));
    const [org] = founder ? await query.for('update') : await query;
    if (!org) throw new ConsoleNotFoundError('Organization not found');
    const [membership] = await tx
      .select({ role: organizationMemberships.role })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.organizationId, orgId),
          eq(organizationMemberships.systemUserId, actor),
          eq(organizationMemberships.status, 'ACTIVE'),
        ),
      );
    if (membership?.role !== 'OWNER') throw new ConsoleAccessError('Owner access required');
    if (founder && org.foundingOwnerId !== actor)
      throw new ConsoleAccessError('Only the Owner who created the organization can do this');
    if (org.status !== 'ACTIVE') throw new ConsoleConflictError('Only an active organization can be closed');
    return org;
  }
}
