import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import {
  ORGANIZATION_CLOSING,
  ORGANIZATION_CLOSURE_NOTICE_DAYS,
  type OrganizationClosingError as OrganizationClosingErrorBody,
  type OrganizationClosure,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import {
  invitations,
  organizationChangeRequests,
  organizationMemberships,
  systemUsers,
} from '../schema/auth.schema.js';
import { apiCredentials, organizations } from '../schema/organizations.schema.js';
import { programs } from '../schema/programs.schema.js';
import { webhookEndpoints } from '../schema/webhooks.schema.js';
import { licenseOrders } from '../schema/licensing.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { ENDABLE_VOUCHER_STATUSES } from './voucher-end.js';
import { asOwnRole } from '../rls.js';
import { ConsoleAccessError, ConsoleConflictError, ConsoleNotFoundError } from './console-organizations.repository.js';
import { recordAudit } from './audit.repository.js';
import { recordEvent } from './events.repository.js';
import { cancelScheduledSuspension, impactFigures, supportEmail } from './organization-suspensions.repository.js';
import { queueEmail, type NewOutboundEmail } from './outbound-emails.repository.js';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type Organization = typeof organizations.$inferSelect;

const DAY_MS = 24 * 60 * 60 * 1000;

/** What an email about closing says, to an Owner or (unrefunded copies only) OctaP's support. */
export interface ClosureEmailContext {
  kind: 'SCHEDULED' | 'CANCELLED' | 'CLOSED' | 'REFUNDS_INCOMPLETE';
  organizationId: string;
  organizationName: string;
  /** The recipient's address. */
  to: string;
  /** When it closes or closed (ISO): scheduled, closed and unrefunded only. */
  closesAt: string | null;
  contactEmail: string | null;
  /**
   * `REFUNDS_INCOMPLETE`: how many unused copies bought with points weren't refunded yet. `CLOSED`: how
   * many still weren't when it closed (none: left out).
   */
  unrefunded?: number;
}

/** Builds the queued email, or null when email isn't set up: the console and webhooks still tell the team. */
export type ComposeClosureEmail = ((context: ClosureEmailContext) => NewOutboundEmail) | null;

/** What a `DEACTIVATE` request keeps in its payload. */
interface ClosurePayload {
  /** An Owner's request: the notice it would give, as of asking; fixed again at approval. */
  noticeDays?: number;
  /** A System Admin's request: why, and whether it archives at approval. */
  reasonCode?: string;
  immediate?: boolean;
  /** When it was approved (ISO): the vouchers live then end, the copies held then are refunded. */
  approvedAt?: string;
  /** When it closes (ISO), set at approval. */
  effectiveAt?: string;
  /** When it closed (ISO); null while it waits. */
  appliedAt?: string | null;
  /** Set at approval, until every voucher live then is ended and every copy held then refunded. */
  refundsPending?: boolean;
  /** When the Owners and OctaP's support were told a refund failed (ISO): once per closing. */
  refundsReportedAt?: string | null;
  /** When a suspension paused the countdown (ISO); null while it runs. */
  pausedAt?: string | null;
}

/**
 * How many days' notice closing gives (#19): the longest notice period among the organization's
 * programs, what its terms promise members for a change that gives them less, and never below
 * `ORGANIZATION_CLOSURE_NOTICE_DAYS` (30, P2B 2019/1150 Art. 4.2). Read at approval, when the notice
 * starts, so a program's notice raised while the request waited is the one members get.
 */
export async function closureNoticeDays(tx: DrizzleDb, organizationId: string): Promise<number> {
  const [row] = await asOwnRole(tx, (inner) =>
    inner
      .select({ longest: sql<number | null>`max(${programs.noticeDays})` })
      .from(programs)
      .where(eq(programs.organizationId, organizationId)),
  );
  return Math.max(ORGANIZATION_CLOSURE_NOTICE_DAYS, Number(row?.longest ?? 0));
}

/** The copies of an organization's vouchers, as a filter on `voucher_ownerships`. */
const copiesOf = (tx: DrizzleDb, organizationId: string) =>
  inArray(
    voucherOwnerships.voucherId,
    tx.select({ id: vouchers.id }).from(vouchers).where(eq(vouchers.organizationId, organizationId)),
  );

/**
 * Nothing is usable after the organization closes (#19): brings each copy members hold forward to the
 * closing date when its own deadline is later (or it has none), keeping that deadline to give back.
 * At approval, and at reinstatement after a suspension paused the closing.
 */
async function capCopies(tx: DrizzleDb, organizationId: string, closesAt: Date, now: Date): Promise<void> {
  await asOwnRole(tx, (inner) =>
    inner
      .update(voucherOwnerships)
      .set({
        expiresAtBeforeClosure: sql`${voucherOwnerships.expiresAt}`,
        cappedByClosure: true,
        expiresAt: closesAt,
        updatedAt: now,
      })
      .where(
        and(
          copiesOf(inner, organizationId),
          inArray(voucherOwnerships.status, ['AVAILABLE', 'RESERVED']),
          eq(voucherOwnerships.cappedByClosure, false),
          or(isNull(voucherOwnerships.expiresAt), gt(voucherOwnerships.expiresAt, closesAt)),
        ),
      ),
  );
}

/** Gives each copy still unused its own deadline back: the closing was cancelled, or paused. */
async function uncapCopies(tx: DrizzleDb, organizationId: string, now: Date): Promise<void> {
  await asOwnRole(tx, (inner) =>
    inner
      .update(voucherOwnerships)
      .set({
        expiresAt: sql`${voucherOwnerships.expiresAtBeforeClosure}`,
        expiresAtBeforeClosure: null,
        cappedByClosure: false,
        updatedAt: now,
      })
      .where(
        and(
          copiesOf(inner, organizationId),
          eq(voucherOwnerships.cappedByClosure, true),
          inArray(voucherOwnerships.status, ['AVAILABLE', 'RESERVED']),
        ),
      ),
  );
}

/**
 * A copy's deadline while its organization is closing (#19): the closing date when its own deadline is
 * later or it has none, recorded so it can be given back. For a copy being issued or confirmed, spread
 * into its row. Reads `closes_at` on the server's own role, so it works inside a tenant's RLS block.
 */
export async function deadlineBeforeClosing(
  tx: DrizzleDb,
  organizationId: string,
  deadline: Date | null,
): Promise<{ expiresAt: Date | null; cappedByClosure: boolean; expiresAtBeforeClosure: Date | null }> {
  const [org] = await asOwnRole(tx, (inner) =>
    inner.select({ closesAt: organizations.closesAt }).from(organizations).where(eq(organizations.id, organizationId)),
  );
  const closesAt = org?.closesAt ?? null;
  if (!closesAt || (deadline && deadline.getTime() <= closesAt.getTime()))
    return { expiresAt: deadline, cappedByClosure: false, expiresAtBeforeClosure: null };
  return { expiresAt: closesAt, cappedByClosure: true, expiresAtBeforeClosure: deadline };
}

/**
 * A suspension pauses a scheduled closing (#19): a suspended organization's customers can only look, so
 * the days it is suspended don't count against their notice. `closes_at` is cleared meanwhile (the date
 * no longer holds) and copies get their own deadline back until reinstatement. Called where the
 * organization becomes `SUSPENDED`, in that transaction. Nothing scheduled: nothing to do.
 */
export async function pauseClosure(tx: Tx, organizationId: string, now: Date): Promise<void> {
  const [request] = await tx
    .select({ id: organizationChangeRequests.id, payload: organizationChangeRequests.payload })
    .from(organizationChangeRequests)
    .where(scheduledClosures(eq(organizationChangeRequests.organizationId, organizationId)))
    .for('update');
  if (!request || (request.payload as ClosurePayload).pausedAt) return;
  await tx
    .update(organizationChangeRequests)
    .set({ payload: { ...(request.payload as Record<string, unknown>), pausedAt: now.toISOString() } })
    .where(eq(organizationChangeRequests.id, request.id));
  await tx.update(organizations).set({ closesAt: null, updatedAt: now }).where(eq(organizations.id, organizationId));
  await uncapCopies(tx, organizationId, now);
}

/**
 * Reinstated: the closing date moves later by the time the organization was suspended, copies are
 * capped at the new date, and the team is told it (`organization.closure_scheduled`). Called where the
 * organization becomes `ACTIVE` again, in that transaction.
 */
export async function resumeClosure(tx: Tx, organizationId: string, now: Date): Promise<void> {
  const [request] = await tx
    .select({ id: organizationChangeRequests.id, payload: organizationChangeRequests.payload })
    .from(organizationChangeRequests)
    .where(scheduledClosures(eq(organizationChangeRequests.organizationId, organizationId)))
    .for('update');
  const payload = request?.payload as (ClosurePayload & Record<string, unknown>) | undefined;
  if (!request || !payload?.pausedAt || !payload.effectiveAt) return;
  const paused = Math.max(0, now.getTime() - new Date(payload.pausedAt).getTime());
  const closesAt = new Date(new Date(payload.effectiveAt).getTime() + paused);
  await tx
    .update(organizationChangeRequests)
    .set({ payload: { ...payload, effectiveAt: closesAt.toISOString(), pausedAt: null } })
    .where(eq(organizationChangeRequests.id, request.id));
  await tx.update(organizations).set({ closesAt, updatedAt: now }).where(eq(organizations.id, organizationId));
  await capCopies(tx, organizationId, closesAt, now);
  await recordEvent(tx, {
    organizationId,
    type: 'organization.closure_scheduled',
    payload: { changeRequestId: request.id, closesAt: closesAt.toISOString() },
  });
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

/**
 * A write refused while the organization is closing: 409 `ORGANIZATION_CLOSING`, with `closesAt` for
 * the console to show in its reader's language. The message stays plain English, without the date.
 */
export class OrganizationClosingError extends HttpException {
  constructor(closesAt: Date) {
    const body: OrganizationClosingErrorBody = {
      statusCode: 409,
      code: ORGANIZATION_CLOSING,
      closesAt: closesAt.toISOString(),
      message:
        'This organization is closing: customers use what they hold until then, but nothing new is earned, started or bought',
    };
    super(body, 409);
  }
}

/**
 * Refuses new business while the organization is closing (#19): earns (a purchase below one point
 * too), new campaigns, starting or resuming one, and license orders and renewals. Vouchers may still go
 * live, so customers can spend their points before the date; their redemptions, voucher use, refunds
 * and reads go on. Sandbox earns aren't refused: they touch no member. Reads `closes_at` on the
 * server's own role, so it works inside a tenant's RLS block as well as outside one. It takes no lock:
 * a write that began before the approval committed can still land, which is fine, as the closing only
 * starts at approval.
 */
export async function requireNotClosing(tx: DrizzleDb, organizationId: string): Promise<void> {
  const [org] = await asOwnRole(tx, (inner) =>
    inner.select({ closesAt: organizations.closesAt }).from(organizations).where(eq(organizations.id, organizationId)),
  );
  if (org?.closesAt) throw new OrganizationClosingError(org.closesAt);
}

/**
 * At a System Admin's approval of a `DEACTIVATE` request: schedules the closing `noticeDays` ahead (0:
 * at once, for a System Admin's immediate archive), sets `closes_at`, caps the copies members hold at
 * that date, and tells the team (event and email). The closure worker then ends the vouchers live now
 * and refunds the copies bought with points held now (`refundsPending`), and archives when due. A
 * suspended organization's closing starts paused, and runs once it is reinstated. In the review's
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
): Promise<{ closesAt: Date }> {
  const closesAt = new Date(now.getTime() + noticeDays * DAY_MS);
  const paused = org.status === 'SUSPENDED' && noticeDays > 0;
  // No license is bought for time after the closing date: a QR code shown before the approval stops
  // working too. Money sent to it anyway is unmatched (`ORDER_CANCELED`), for a System Admin to refund.
  const canceledOrders = await asOwnRole(tx, (inner) =>
    inner
      .update(licenseOrders)
      .set({ status: 'CANCELED', updatedAt: now })
      .where(and(eq(licenseOrders.organizationId, org.id), eq(licenseOrders.status, 'PENDING')))
      .returning({ id: licenseOrders.id }),
  );
  await tx
    .update(organizationChangeRequests)
    .set({
      payload: {
        ...payload,
        noticeDays,
        approvedAt: now.toISOString(),
        effectiveAt: closesAt.toISOString(),
        appliedAt: null,
        refundsPending: true,
        refundsReportedAt: null,
        pausedAt: paused ? now.toISOString() : null,
        canceledLicenseOrders: canceledOrders.length,
      },
    })
    .where(eq(organizationChangeRequests.id, changeRequestId));
  if (paused) return { closesAt };
  await tx.update(organizations).set({ closesAt, updatedAt: now }).where(eq(organizations.id, org.id));
  // An immediate archive caps nothing: the worker refunds and archives right away.
  if (noticeDays > 0) {
    await capCopies(tx, org.id, closesAt, now);
    await emailOwners(tx, org, compose, { kind: 'SCHEDULED', closesAt: closesAt.toISOString() });
    await recordEvent(tx, {
      organizationId: org.id,
      type: 'organization.closure_scheduled',
      payload: { changeRequestId, closesAt: closesAt.toISOString() },
    });
  }
  return { closesAt };
}

/**
 * Archives the organization for good, in the caller's transaction, under its lock: `ARCHIVED`, its API
 * keys revoked, its webhook endpoints turned off (after `organization.closed` is queued, so it is the
 * last event they get), its pending invitations revoked, its other pending change requests and any
 * scheduled suspension cancelled. Customers keep reading their history in the member portal, and its
 * Owners its sealed records.
 */
export async function archiveOrganization(
  tx: Tx,
  org: Organization,
  changeRequestId: string,
  now: Date,
  compose: ComposeClosureEmail,
  unrefundedCopies = 0,
): Promise<void> {
  await cancelScheduledSuspension(tx, org.id, 'Organization archived');
  await tx
    .update(organizations)
    .set({ status: 'ARCHIVED', closesAt: null, updatedAt: now })
    .where(eq(organizations.id, org.id));
  // Copies still unrefunded are listed in the audit row below; OctaP's support hears of them too.
  await emailOwners(
    tx,
    org,
    compose,
    { kind: 'CLOSED', closesAt: now.toISOString(), unrefunded: unrefundedCopies },
    unrefundedCopies > 0,
  );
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
      ...(unrefundedCopies > 0 ? { unrefundedCopies } : {}),
    },
  });
}

/** The active Owners' sign-in emails. */
async function ownerEmails(tx: Tx, organizationId: string): Promise<string[]> {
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
  return owners.map((owner) => owner.email);
}

/** One email to each active Owner (and, with `support`, to OctaP's support), queued in the change's transaction. */
async function emailOwners(
  tx: Tx,
  org: Organization,
  compose: ComposeClosureEmail,
  about: Pick<ClosureEmailContext, 'kind' | 'closesAt' | 'unrefunded'>,
  support = false,
): Promise<void> {
  if (!compose) return;
  const contactEmail = supportEmail();
  const to = await ownerEmails(tx, org.id);
  if (support && contactEmail) to.push(contactEmail);
  for (const address of to)
    await queueEmail(
      tx,
      compose({ ...about, organizationId: org.id, organizationName: org.name, to: address, contactEmail }),
    );
}

/** What a closing's refunds still have to do, as of `now`. */
export interface ClosureRefundsLeft {
  /** Vouchers live at approval and not ended yet. */
  vouchersToEnd: string[];
  /** Unused copies bought with points, held at approval and not refunded yet. */
  copiesToRefund: { id: string; serialCode: string; loyaltyTransactionId: string }[];
  /** Such copies with a use or a claim still settling: refunded once it settles, if still unused. */
  copiesSettling: number;
}

/** What one refund pass did, for the closing's record. */
export interface ClosureRefundPass {
  endedVouchers: number;
  refundedCopies: number;
  failedToEnd: { voucherId: string; reason: string }[];
  notRefunded: { voucherOwnershipId: string; serialCode: string; reason: string }[];
}

/**
 * A business closing (#19). An Owner asks with a `DEACTIVATE` change request (the governance
 * repository), or a System Admin does; a System Admin approves it, which schedules the closing; then
 * the worker ends the vouchers live then, refunds the copies held then, and archives the organization
 * when due. Here: what the Owners read, an Owner withdrawing or cancelling, and the worker's steps.
 */
@Injectable()
export class OrganizationClosuresRepository {
  private readonly logger = new Logger(OrganizationClosuresRepository.name);

  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** Where closing stands and what it would end, for an active Owner of an active or suspended organization. */
  view(actor: string, orgId: string, now = new Date()): Promise<OrganizationClosure> {
    return this.db.transaction(async (tx) => {
      await this.requireOwner(tx, actor, orgId, false);
      return this.viewIn(tx, orgId, now);
    });
  }

  /**
   * Any Owner takes it back: a request still waiting is withdrawn, an approved one cancelled before it
   * closes (`closes_at` cleared, copies given their own deadline back, the team told). What was ended
   * and refunded at approval stays so. A 409 when there is neither.
   */
  cancel(actor: string, orgId: string, compose: ComposeClosureEmail = null) {
    return this.db.transaction(async (tx) => {
      const org = await this.requireOwner(tx, actor, orgId, true);
      const request = await this.current(tx, orgId);
      if (!request) throw new ConsoleConflictError('Closing this organization was not requested');
      const now = new Date();
      // Under the request's lock: a refund pass in flight finishes first, and none starts after.
      await tx
        .select({ id: organizationChangeRequests.id })
        .from(organizationChangeRequests)
        .where(eq(organizationChangeRequests.id, request.id))
        .for('update');
      await tx
        .update(organizationChangeRequests)
        .set({
          status: 'CANCELLED',
          reviewedAt: now,
          updatedAt: now,
          payload: sql`${organizationChangeRequests.payload} || ${JSON.stringify({ cancelReason: 'Withdrawn by an Owner', cancelledById: actor })}::jsonb`,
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
        await uncapCopies(tx, orgId, now);
        await emailOwners(tx, org, compose, { kind: 'CANCELLED', closesAt: null });
        await recordEvent(tx, {
          organizationId: orgId,
          type: 'organization.closure_cancelled',
          payload: { changeRequestId: request.id },
        });
      }
      return this.viewIn(tx, orgId, now);
    });
  }

  /**
   * Archives every organization whose closing came due (the worker), each in its own transaction, so
   * one that fails leaves the others; with `organizationId`, that one only (a System Admin's immediate
   * archive). Returns how many it archived.
   */
  async applyDue(now = new Date(), compose: ComposeClosureEmail = null, organizationId?: string): Promise<number> {
    const due = await this.db
      .select({ id: organizationChangeRequests.id, organizationId: organizationChangeRequests.organizationId })
      .from(organizationChangeRequests)
      .where(
        scheduledClosures(
          sql`(${organizationChangeRequests.payload}->>'effectiveAt')::timestamptz <= ${now.toISOString()}::timestamptz`,
          // Paused by a suspension: its date moves when the organization is reinstated.
          sql`${organizationChangeRequests.payload}->>'pausedAt' is null`,
          ...(organizationId ? [eq(organizationChangeRequests.organizationId, organizationId)] : []),
        ),
      );
    let applied = 0;
    for (const { id, organizationId: orgId } of due) {
      try {
        // A closing is always an organization's own request.
        if (await this.applyOne(id, orgId as string, now, compose)) applied += 1;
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
      const payload = request.payload as ClosurePayload & Record<string, unknown>;
      // Suspended meanwhile, an Owner's closing waits for the reinstatement (`resumeClosure`); a System
      // Admin's immediate archive goes ahead.
      if (org.status === 'SUSPENDED' && !payload.immediate) return false;
      // Refunds never finished: the closing goes ahead, and the closed email and the audit row say how
      // many copies are left (nothing is tried after the archive: points can't be spent then).
      const left = payload.refundsPending ? await this.refundsLeftIn(tx, organizationId, payload, now) : undefined;
      const unrefunded = left ? left.copiesToRefund.length + left.copiesSettling : 0;
      await tx
        .update(organizationChangeRequests)
        .set({ payload: { ...payload, appliedAt: now.toISOString(), refundsPending: false } })
        .where(eq(organizationChangeRequests.id, id));
      // Archived another way meanwhile: nothing more to do.
      if (org.status === 'ARCHIVED') return false;
      await archiveOrganization(tx, org, id, now, compose, unrefunded);
      return true;
    });
  }

  private async viewIn(tx: Tx, orgId: string, now: Date): Promise<OrganizationClosure> {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId));
    const request = await this.current(tx, orgId);
    const payload = (request?.payload ?? {}) as ClosurePayload;
    const scheduled = request?.status === 'APPROVED';
    const paused = scheduled && !!payload.pausedAt;
    const left = scheduled && payload.refundsPending ? await this.refundsLeftIn(tx, orgId, payload, now) : undefined;
    return {
      state: !request ? 'NONE' : scheduled ? 'SCHEDULED' : 'PENDING',
      changeRequestId: request?.id ?? null,
      requestedAt: request?.createdAt.toISOString() ?? null,
      closesAt: scheduled && !paused ? (payload.effectiveAt ?? null) : null,
      paused,
      canRequest: !request && org.status === 'ACTIVE',
      // Fixed at approval; while it waits, what approving now would give.
      noticeDays:
        scheduled && payload.noticeDays !== undefined ? payload.noticeDays : await closureNoticeDays(tx, orgId),
      refundsPending: left ? left.copiesToRefund.length + left.copiesSettling : 0,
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
          sql`(${organizationChangeRequests.status} = 'PENDING' or ${organizationChangeRequests.payload}->>'effectiveAt' is not null)`,
        ),
      )
      .orderBy(sql`${organizationChangeRequests.createdAt} desc`)
      .limit(1);
    return request;
  }

  /** Closings approved whose refunds aren't done (the closure worker), with the System Admin who approved. */
  async refundsDue(
    organizationId?: string,
  ): Promise<{ id: string; organizationId: string; approvedBy: string | null }[]> {
    const rows = await this.db
      .select({
        id: organizationChangeRequests.id,
        organizationId: organizationChangeRequests.organizationId,
        approvedBy: organizationChangeRequests.reviewedById,
      })
      .from(organizationChangeRequests)
      .where(
        scheduledClosures(
          sql`(${organizationChangeRequests.payload}->>'refundsPending')::boolean is true`,
          ...(organizationId ? [eq(organizationChangeRequests.organizationId, organizationId)] : []),
        ),
      );
    // A closing is always an organization's own request.
    return rows.map((row) => ({ ...row, organizationId: row.organizationId as string }));
  }

  /**
   * One refund pass of one closing, under its request's lock, skipped (null) when another worker holds
   * it or it is no longer pending. `pass` ends and refunds what `left` lists, on other connections; then
   * `refundsPending` stays set while anything is left. The pass is recorded in the audit log when it
   * ended or refunded something, when it finished, and at the first failure, which is also reported to
   * the Owners and OctaP's support: a copy that keeps failing isn't recorded again every minute.
   */
  async refundPass(
    id: string,
    now: Date,
    compose: ComposeClosureEmail,
    pass: (left: ClosureRefundsLeft) => Promise<ClosureRefundPass>,
  ): Promise<(ClosureRefundPass & { done: boolean }) | null> {
    return this.db.transaction(async (tx) => {
      const [request] = await tx
        .select({
          organizationId: organizationChangeRequests.organizationId,
          payload: organizationChangeRequests.payload,
        })
        .from(organizationChangeRequests)
        .where(
          scheduledClosures(
            eq(organizationChangeRequests.id, id),
            sql`(${organizationChangeRequests.payload}->>'refundsPending')::boolean is true`,
          ),
        )
        .for('update', { skipLocked: true });
      if (!request) return null;
      const organizationId = request.organizationId as string;
      const payload = request.payload as ClosurePayload & Record<string, unknown>;
      const result = await pass(await this.refundsLeftIn(this.db, organizationId, payload, now));
      const left = await this.refundsLeftIn(this.db, organizationId, payload, now);
      const done = left.vouchersToEnd.length + left.copiesToRefund.length + left.copiesSettling === 0;
      const failed = result.failedToEnd.length + result.notRefunded.length > 0;
      const report = failed && !payload.refundsReportedAt;
      await tx
        .update(organizationChangeRequests)
        .set({
          payload: {
            ...payload,
            refundsPending: !done,
            ...(report ? { refundsReportedAt: now.toISOString() } : {}),
          },
        })
        .where(eq(organizationChangeRequests.id, id));
      if (result.endedVouchers + result.refundedCopies > 0 || report || done)
        await recordAudit(tx, {
          organizationId,
          action: 'organization.closure_refunds',
          targetType: 'organization',
          targetId: organizationId,
          changes: { changeRequestId: id, at: now.toISOString(), done, ...result },
        });
      if (report) {
        const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
        await emailOwners(
          tx,
          org,
          compose,
          {
            kind: 'REFUNDS_INCOMPLETE',
            closesAt: payload.effectiveAt ?? null,
            unrefunded: left.copiesToRefund.length + left.copiesSettling,
          },
          true,
        );
      }
      return { ...result, done };
    });
  }

  /**
   * What a closing's refunds still have to do: the vouchers End now accepts that existed at approval
   * (ones created during the notice may go live), and the unused copies bought with points claimed by
   * then, unused before their own deadline (the closing's cap aside).
   */
  private async refundsLeftIn(
    db: DrizzleDb,
    organizationId: string,
    payload: ClosurePayload,
    now: Date,
  ): Promise<ClosureRefundsLeft> {
    const approvedAt = new Date(payload.approvedAt ?? payload.effectiveAt ?? now.toISOString());
    return asOwnRole(db, async (inner) => {
      const toEnd = await inner
        .select({ id: vouchers.id })
        .from(vouchers)
        .where(
          and(
            eq(vouchers.organizationId, organizationId),
            inArray(vouchers.status, [...ENDABLE_VOUCHER_STATUSES]),
            eq(vouchers.publishStatus, 'PUBLISHED'),
            lte(vouchers.createdAt, approvedAt),
            or(isNull(vouchers.expiresAt), gt(vouchers.expiresAt, now)),
          ),
        );
      const ownDeadline = sql`case when ${voucherOwnerships.cappedByClosure} then ${voucherOwnerships.expiresAtBeforeClosure} else ${voucherOwnerships.expiresAt} end`;
      const held = await inner
        .select({
          id: voucherOwnerships.id,
          serialCode: voucherOwnerships.serialCode,
          status: voucherOwnerships.status,
          loyaltyTransactionId: voucherOwnerships.loyaltyTransactionId,
          pendingOperationId: voucherOwnerships.pendingOperationId,
        })
        .from(voucherOwnerships)
        .where(
          and(
            copiesOf(inner, organizationId),
            isNotNull(voucherOwnerships.loyaltyTransactionId),
            lte(voucherOwnerships.claimedAt, approvedAt),
            inArray(voucherOwnerships.status, ['AVAILABLE', 'RESERVED']),
            sql`(${ownDeadline} is null or ${ownDeadline} > ${now.toISOString()}::timestamptz)`,
          ),
        );
      const settling = held.filter((copy) => copy.status === 'RESERVED' || copy.pendingOperationId);
      return {
        vouchersToEnd: toEnd.map((row) => row.id),
        copiesToRefund: held
          .filter((copy) => !settling.includes(copy))
          .map((copy) => ({
            id: copy.id,
            serialCode: copy.serialCode,
            loyaltyTransactionId: copy.loyaltyTransactionId as string,
          })),
        copiesSettling: settling.length,
      };
    });
  }

  /**
   * An active Owner of an active organization (or a suspended one, whose Owners still read it and may
   * cancel: the countdown is paused meanwhile). With `lock`, the organization row is held for update.
   */
  private async requireOwner(tx: Tx, actor: string, orgId: string, lock: boolean): Promise<Organization> {
    const query = tx.select().from(organizations).where(eq(organizations.id, orgId));
    const [org] = lock ? await query.for('update') : await query;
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
    if (org.status !== 'ACTIVE' && org.status !== 'SUSPENDED')
      throw new ConsoleConflictError('Only an active or suspended organization can be closed');
    return org;
  }
}
