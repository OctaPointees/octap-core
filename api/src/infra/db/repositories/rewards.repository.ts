import { Inject, Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq, desc, asc, and, sql, ne, isNull, count, inArray, type SQL } from 'drizzle-orm';
import {
  DEFAULT_VOUCHER_REFUND_POLICY,
  VOUCHER_MIN_USE_WINDOW_MS,
  voucherUseDeadline,
  type CancelledBy,
  type ClaimVoucherResponse,
  type CreateVoucherRequest,
  type VoucherApprovalSnapshot,
  type VoucherBatchOutcome,
  type VoucherFieldDifference,
} from '@octap/contracts';
import { voucherRefundPolicies } from '../schema/voucher-refund-policies.schema.js';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import {
  vouchers,
  voucherApprovalRequests,
  voucherImportBatches,
  voucherOwnerships,
} from '../schema/rewards.schema.js';
import { creditOwnerships, loyaltyTransactions } from '../schema/credits.schema.js';
import { operations } from '../schema/operations.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { campaigns } from '../schema/campaigns.schema.js';
import { organizationCustomers, customers } from '../schema/members.schema.js';
import { recordEvent } from './events.repository.js';
import { closeDisputesFixedElsewhere } from './disputes.repository.js';
import { recordAudit } from './audit.repository.js';
import {
  recordVoucherEvent,
  recordVoucherExpired,
  recordVoucherReturned,
  recordVoucherSubmitted,
} from './voucher-events.js';
import { classifyEndCopies, endRefusal } from './voucher-end.js';
import { deadlineBeforeClosing } from './organization-closures.repository.js';
import {
  ABANDONED_POS_HOLD_GRACE_MS,
  CANCELLED_BY,
  cancelledByOf,
  HoldCancelError,
  VOUCHER_CLAIM_RESERVE_COMMAND_TYPE,
  insufficientPoints,
  releaseAbandonedPosHolds,
  expireDueBuckets,
  returnVoucherUnit,
  voucherClaimReference,
} from './credits.repository.js';
import {
  acceptCommand,
  canonicalJson,
  lockIdempotencyKey,
  OperationPayloadConflictError,
} from './operations.repository.js';
import { MemberEligibilityError } from './member-eligibility.js';
import { asOwnRole, withTenant } from '../rls.js';
import { tenantOf, withTenantOf } from './tenant-lookup.js';
import { takeLicenseTransaction } from './license-enforcement.js';
import { expireDueVouchers, noticeExpiringVouchers, type ExpiredVouchers, type ExpiryScope } from './voucher-expiry.js';
import { hasRequestActor, outsideRequestContext } from '#observability/request-context.js';

/** Rows of each kind one expiry pass writes in a transaction. */
export const VOUCHER_EXPIRY_BATCH_SIZE = 500;

type Voucher = typeof vouchers.$inferSelect;

/** Inside the minimum use window the contract refuses to claim or grant, so this refuses first. */
const expiresTooSoon = (voucher: Pick<Voucher, 'expiresAt'>): boolean =>
  voucher.expiresAt !== null && voucher.expiresAt.getTime() < Date.now() + VOUCHER_MIN_USE_WINDOW_MS;
/** A claim's key must not be one a points transaction already used. */
async function usedKeyConflict(tx: DrizzleDb, organizationId: string, idempotencyKey: string) {
  const usedKey = await tx.query.loyaltyTransactions.findFirst({
    where: and(
      eq(loyaltyTransactions.organizationId, organizationId),
      eq(loyaltyTransactions.idempotencyKey, idempotencyKey),
    ),
  });
  if (usedKey) throw new OperationPayloadConflictError(idempotencyKey);
}
type VoucherPatch = Partial<
  Omit<typeof vouchers.$inferInsert, 'id' | 'organizationId' | 'claimedCount' | 'createdAt' | 'updatedAt'>
>;

/** Every claim is accepted under this type, then becomes a reserve (paid) or a grant (free). */
const VOUCHER_CLAIM_COMMAND_TYPE = 'VOUCHER_CLAIM';
/** Worker-signed: freezes a voucher's terms on-chain. */
export const VOUCHER_PUBLISH_COMMAND_TYPE = 'VOUCHER_TERMS_PUBLISH';
/** Worker-signed: records a voucher for a customer without spending their points. */
export const VOUCHER_GRANT_COMMAND_TYPE = 'VOUCHER_GRANT';
/** Customer-signed: marks a voucher used. */
export const VOUCHER_USE_COMMAND_TYPE = 'VOUCHER_USE_RESERVE';

/** The vouchers a use covers: one before OCT-218, and one or several since. */
export function voucherUseOwnershipIds(payload: unknown): string[] {
  const { voucherOwnershipIds, voucherOwnershipId } = (payload ?? {}) as {
    voucherOwnershipIds?: string[];
    voucherOwnershipId?: string;
  };
  return voucherOwnershipIds ?? (voucherOwnershipId ? [voucherOwnershipId] : []);
}

export interface ConfirmVoucherGrantParams {
  voucherOwnershipId: string;
  digest: string;
  /** `VoucherGranted.issued_at_ms` (see `voucherIssuedAt`). */
  issuedAt: Date;
}
const CLAIM_COMMAND_TYPES = [
  VOUCHER_CLAIM_COMMAND_TYPE,
  VOUCHER_CLAIM_RESERVE_COMMAND_TYPE,
  VOUCHER_GRANT_COMMAND_TYPE,
];
/** The promise: once publishing starts, these cannot change. */
const PUBLISHED_FIELDS = [
  'code',
  'title',
  'description',
  'pointsCost',
  'discountType',
  'discountValue',
  'terms',
  'startsAt',
  'expiresAt',
  'validForDays',
] as const;

/** A voucher rule a request broke. `RewardsService` maps `kind` to the HTTP status. */
export class RewardsRuleError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'CONFLICT' | 'INVALID' | 'FORBIDDEN',
    message: string,
  ) {
    super(message);
    this.name = 'RewardsRuleError';
  }
}

/**
 * Whether a voucher field keeps its value: `numeric` is compared as a number ("50.00" is 50), a date by
 * its time, and `jsonb` (`terms`, `metadata`) by content, since Postgres reorders an object's keys.
 */
function sameVoucherField(key: string, before: unknown, after: unknown): boolean {
  if (before instanceof Date || after instanceof Date) {
    return (before as Date | null)?.getTime() === (after as Date | null)?.getTime();
  }
  if (key === 'discountValue' && before !== null && after !== null && before !== undefined && after !== undefined) {
    return Number(before) === Number(after);
  }
  return canonicalJson(before ?? null) === canonicalJson(after ?? null);
}

const notFound = (message: string) => new RewardsRuleError('NOT_FOUND', message);
const OWNER_ACTIVATION_NEEDS_SEEN =
  'This organization requires approval: send expectedUpdatedAt, the updatedAt of the voucher you reviewed';
const NOT_REVIEWED_IN_BATCH = 'Not among the vouchers you reviewed (seen); review the batch again';
const conflict = (message: string) => new RewardsRuleError('CONFLICT', message);
const invalid = (message: string) => new RewardsRuleError('INVALID', message);
const forbidden = (message: string) => new RewardsRuleError('FORBIDDEN', message);

/**
 * Who is writing a voucher, for the approval rules (OCT-59). An Owner never needs approval. A
 * Business Developer (`DEVELOPER`) writes drafts, and activates them only while the organization does
 * not require approval. An API key (`CREDENTIAL`) asking for `ACTIVE` there is queued for approval.
 */
export type VoucherActor =
  | { role: 'OWNER'; userId?: string }
  | { role: 'DEVELOPER'; userId: string }
  | { role: 'CREDENTIAL'; credentialId: string };
const OWNER: VoucherActor = { role: 'OWNER' };

/** Whoever acts, as the `*_user_id` / `*_credential_id` pair a voucher or a batch records. */
function actorIds(actor: VoucherActor): { userId: string | null; credentialId: string | null } {
  return actor.role === 'CREDENTIAL'
    ? { userId: null, credentialId: actor.credentialId }
    : { userId: actor.userId ?? null, credentialId: null };
}

/**
 * An Owner deciding on a voucher they reviewed: it must be the one they saw, its `updatedAt` unchanged
 * since (an edit, a withdrawal or a new submission all change it), or someone else's change would go
 * live unseen (OCT-324). Compared in milliseconds, the precision the API returns.
 */
function requireSeen(voucher: Voucher, seen: Date | null | undefined, missing: string) {
  if (!seen) throw invalid(missing);
  if (seen.getTime() !== voucher.updatedAt.getTime())
    throw conflict('This voucher changed since you reviewed it; review it again');
}

/** The terms an Owner reviews when a voucher is submitted, and that approving it publishes (OCT-324). */
function approvalSnapshot(voucher: Voucher): VoucherApprovalSnapshot {
  return {
    code: voucher.code,
    title: voucher.title,
    description: voucher.description,
    pointsCost: Number(voucher.pointsCost),
    discountType: voucher.discountType,
    discountValue: voucher.discountValue,
    terms: voucher.terms ?? null,
    totalSupply: voucher.totalSupply,
    perMemberLimit: voucher.perMemberLimit,
    startsAt: voucher.startsAt?.toISOString() ?? null,
    expiresAt: voucher.expiresAt?.toISOString() ?? null,
    validForDays: voucher.validForDays,
  };
}
type VoucherApprovalRequest = typeof voucherApprovalRequests.$inferSelect;
export type VoucherBatch = typeof voucherImportBatches.$inferSelect;

/** Every field a batch item sets, normalized: what a voucher created from it holds (OCT-303). */
export type VoucherBatchValues = Pick<
  typeof vouchers.$inferInsert,
  | 'title'
  | 'description'
  | 'pointsCost'
  | 'discountType'
  | 'discountValue'
  | 'terms'
  | 'totalSupply'
  | 'perMemberLimit'
  | 'startsAt'
  | 'expiresAt'
  | 'validForDays'
  | 'metadata'
>;

/** One item that passed validation, ready to write. `compare` lists how a stored voucher differs. */
export interface VoucherBatchWrite {
  index: number;
  code: string;
  values: VoucherBatchValues;
  compare: (stored: Voucher) => VoucherFieldDifference[];
}

/** What writing one item did; the service turns it into a `VoucherBatchItemResult`. */
export type VoucherBatchWriteResult =
  | { index: number; kind: 'created'; voucher: Voucher | null }
  | { index: number; kind: 'unchanged'; voucher: Voucher; moved: boolean }
  | { index: number; kind: 'conflict' | 'replaced'; voucher: Voucher; differences: VoucherFieldDifference[] };

/** What a batch action did to one voucher; `reason` is set when it `failed`. */
export interface VoucherBatchActionRow {
  voucher: Voucher;
  outcome: VoucherBatchOutcome;
  reason: string | null;
}

/**
 * Never published: its terms never reached the chain, so it may still be archived or activated. A
 * draft, or one paused while publishing whose publish then failed (`PAUSED` + `FAILED`).
 */
const neverPublished = (voucher: Voucher): boolean =>
  (voucher.status === 'DRAFT' || voucher.status === 'PAUSED') &&
  (voucher.publishStatus === 'NOT_PUBLISHED' || voucher.publishStatus === 'FAILED');

/** ENDED, ARCHIVED, or over before the sweep or a read has ended it (OCT-343). */
const campaignClosed = (campaign: { status: string; endsAt: Date }) =>
  campaign.status === 'ENDED' || campaign.status === 'ARCHIVED' || campaign.endsAt < new Date();

/**
 * Every method runs under the voucher's organization's RLS context (`withTenant`), so Postgres itself
 * hides other organizations' vouchers and the vouchers members hold. Methods that start from an id
 * alone (the chain worker, the indexer) first read that row's organization (`tenantOf`).
 */
@Injectable()
export class RewardsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * One batch of the expiry sweep (`VoucherExpiryWorker`), across every organization: an RLS exception,
   * by design, like the outbox trim. See `expireDueVouchers`.
   */
  async expireDue(limit = VOUCHER_EXPIRY_BATCH_SIZE, now = new Date()): Promise<ExpiredVouchers> {
    return this.db.transaction((tx) => expireDueVouchers(tx, { limit, now }));
  }

  /** `voucher.member_expiring` for up to `limit` customer vouchers close to their deadline; how many were sent. */
  async noticeExpiring(limit = VOUCHER_EXPIRY_BATCH_SIZE, now = new Date()): Promise<number> {
    return this.db.transaction((tx) => noticeExpiringVouchers(tx, { limit, now }));
  }

  /**
   * Expires what a read is about to return, before it returns it, so a read never shows `AVAILABLE`
   * or `ACTIVE` for something already expired, whenever the sweep last ran. `scope` is only what that
   * read returns (the catalog's vouchers, one member's vouchers, one claim): the sweep keeps the bulk.
   * It is the system's change, not the caller's: it runs outside the request context, so the events it
   * records carry no actor and are not audited as the reader's.
   */
  async expireDueFor(
    organizationId: string,
    scope: Omit<ExpiryScope, 'organizationId'>,
    db: DrizzleDb = this.db,
  ): Promise<void> {
    await outsideRequestContext(() =>
      withTenant(db, organizationId, async (tx) => {
        for (;;) {
          const done = await expireDueVouchers(tx, { ...scope, organizationId, limit: VOUCHER_EXPIRY_BATCH_SIZE });
          if (done.vouchers < VOUCHER_EXPIRY_BATCH_SIZE && done.memberVouchers < VOUCHER_EXPIRY_BATCH_SIZE) return;
        }
      }),
    );
  }

  /**
   * Pass `tx` to join the caller's transaction (it runs in a savepoint there), e.g. so the console's
   * Owner check commits with the write. Without it, it opens its own transaction.
   */
  async createVoucher(
    data: Omit<CreateVoucherRequest, 'startsAt' | 'expiresAt'> & {
      organizationId: string;
      startsAt?: Date;
      expiresAt?: Date;
    },
    db: DrizzleDb = this.db,
    actor: VoucherActor = OWNER,
  ) {
    const status = data.status ?? 'ACTIVE';
    const creator = actorIds(actor);
    return withTenant(db, data.organizationId, async (tx) => {
      if (data.campaignId) await this.lockCampaignForVouchers(tx, data.organizationId, data.campaignId);
      const [voucher] = await tx
        .insert(vouchers)
        // A voucher becomes ACTIVE only once the chain holds its terms.
        .values({
          ...data,
          status: status === 'ACTIVE' ? 'DRAFT' : status,
          createdByUserId: creator.userId,
          createdByCredentialId: creator.credentialId,
        })
        .onConflictDoNothing({ target: [vouchers.organizationId, vouchers.code] })
        .returning();
      if (!voucher) throw conflict('Voucher code already exists for this organization');
      if (status !== 'ACTIVE') {
        await recordVoucherEvent(tx, 'voucher.created', voucher);
        return voucher;
      }
      if ((await this.activation(tx, data.organizationId, actor)) === 'PUBLISH') {
        const publishing = await this.queuePublish(tx, voucher, actor);
        await recordVoucherEvent(tx, 'voucher.created', publishing);
        return publishing;
      }
      // Created, then submitted: the events in the order they happened.
      await recordVoucherEvent(tx, 'voucher.created', voucher);
      return this.queueApproval(tx, voucher, actor);
    });
  }

  /**
   * Whether activating publishes now or waits for an Owner. Read after the voucher's lock and FOR
   * SHARE, the order a claim takes them, so it cannot deadlock with one; turning the setting on or off
   * (which locks the organization FOR UPDATE) waits for this write instead of racing it.
   */
  private async activation(tx: DrizzleDb, organizationId: string, actor: VoucherActor): Promise<'PUBLISH' | 'QUEUE'> {
    if (actor.role === 'OWNER') return 'PUBLISH';
    if (!(await this.approvalRequired(tx, organizationId))) return 'PUBLISH';
    if (actor.role === 'DEVELOPER')
      throw forbidden('This organization requires approval: submit the voucher for approval instead of activating it');
    return 'QUEUE';
  }

  private async approvalRequired(tx: DrizzleDb, organizationId: string): Promise<boolean> {
    const [org] = await asOwnRole(tx, (own) =>
      own
        .select({ required: organizations.voucherApprovalRequired })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .for('share'),
    );
    return org?.required ?? false;
  }

  /** Waits for an Owner; the fields in `patch` are saved with it. */
  private async queueApproval(tx: DrizzleDb, voucher: Voucher, submitter: VoucherActor, patch: VoucherPatch = {}) {
    const [updated] = await tx
      .update(vouchers)
      .set({ ...patch, status: 'PENDING_APPROVAL', updatedAt: new Date() })
      .where(eq(vouchers.id, voucher.id))
      .returning();
    const by = actorIds(submitter);
    const [request] = await tx
      .insert(voucherApprovalRequests)
      .values({
        organizationId: voucher.organizationId,
        voucherId: voucher.id,
        submittedByUserId: by.userId,
        submittedByCredentialId: by.credentialId,
        // The terms as saved with it, so the Owner reviews exactly what approving publishes.
        snapshot: approvalSnapshot(updated),
      })
      .returning();
    await recordVoucherSubmitted(tx, updated, request);
    return updated;
  }

  /**
   * Fixes the promise, including the refund policy current now, and queues it for the chain.
   * `activator` is recorded as who took it live: whoever activated it, or the Owner who approved it.
   */
  private async queuePublish(tx: DrizzleDb, voucher: Voucher, activator: VoucherActor, patch: VoucherPatch = {}) {
    const by = actorIds(activator);
    const [policy] = await tx
      .select()
      .from(voucherRefundPolicies)
      .where(eq(voucherRefundPolicies.organizationId, voucher.organizationId))
      .orderBy(desc(voucherRefundPolicies.version))
      .limit(1);
    const [updated] = await tx
      .update(vouchers)
      .set({
        ...patch,
        status: 'DRAFT',
        publishStatus: 'PUBLISHING',
        activatedByUserId: by.userId,
        activatedByCredentialId: by.credentialId,
        activatedAt: new Date(),
        refundPolicySnapshot: policy
          ? { ...policy.policy, version: policy.version }
          : { ...DEFAULT_VOUCHER_REFUND_POLICY },
        updatedAt: new Date(),
      })
      .where(eq(vouchers.id, voucher.id))
      .returning();
    await acceptCommand(tx, {
      tenantId: voucher.organizationId,
      // A failed publish can be retried by activating again, so each attempt has its own key.
      idempotencyKey: `voucher-publish:${voucher.id}:${randomUUID()}`,
      commandType: VOUCHER_PUBLISH_COMMAND_TYPE,
      payload: { voucherId: voucher.id },
    });
    return updated;
  }

  /** The chain holds the terms: an activation in progress takes effect. */
  async markVoucherPublished(voucherId: string, suiTermsId: string) {
    await withTenantOf(
      this.db,
      (db) => tenantOf.voucher(db, voucherId),
      (tx) => this.setPublished(tx, voucherId, suiTermsId),
      () => undefined,
    );
  }

  private async setPublished(tx: DrizzleDb, voucherId: string, suiTermsId: string) {
    const [published] = await tx
      .update(vouchers)
      .set({
        publishStatus: 'PUBLISHED',
        suiTermsId,
        // Paused while publishing stays paused.
        status: sql`case when ${vouchers.status} = 'DRAFT' then 'ACTIVE'::voucher_status else ${vouchers.status} end`,
        updatedAt: new Date(),
      })
      .where(and(eq(vouchers.id, voucherId), eq(vouchers.publishStatus, 'PUBLISHING')))
      .returning();
    // Only the confirm that moved it reports, once. One paused while publishing reports when resumed.
    if (published?.status === 'ACTIVE') await recordVoucherEvent(tx, 'voucher.activated', published);
  }

  /** The terms never reached the chain, so the voucher can be edited and activated again. */
  async failVoucherPublish(voucherId: string) {
    await withTenantOf(
      this.db,
      (db) => tenantOf.voucher(db, voucherId),
      async (tx) => {
        const [failed] = await tx
          .update(vouchers)
          .set({ publishStatus: 'FAILED', updatedAt: new Date() })
          .where(and(eq(vouchers.id, voucherId), eq(vouchers.publishStatus, 'PUBLISHING')))
          .returning();
        if (failed) await recordVoucherEvent(tx, 'voucher.publish.failed', failed);
      },
      () => undefined,
    );
  }

  /** Under the caller's organization: another organization's voucher is not found. */
  async findVoucherById(organizationId: string, id: string) {
    return withTenant(this.db, organizationId, (tx) => tx.query.vouchers.findFirst({ where: eq(vouchers.id, id) }));
  }

  async findVoucherByCode(organizationId: string, code: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, (tx) =>
      tx.query.vouchers.findFirst({
        where: and(eq(vouchers.organizationId, organizationId), eq(vouchers.code, code)),
      }),
    );
  }

  async listVouchersByOrganization(organizationId: string) {
    return withTenant(this.db, organizationId, (tx) =>
      tx.query.vouchers.findMany({
        where: eq(vouchers.organizationId, organizationId),
        orderBy: [desc(vouchers.createdAt)],
      }),
    );
  }

  /**
   * Serialize edits with claims; the domain validator sees the merged row under the lock. `db` joins
   * the caller's transaction, as in `createVoucher`. A caller that already holds a lock on the
   * organization row must hold it FOR SHARE: a claim locks this voucher first, then the organization.
   */
  async updateVoucher(
    organizationId: string,
    id: string,
    patch: VoucherPatch,
    /** Throws to refuse the change; `current` is the voucher as it is stored. */
    validate: (merged: Voucher, current: Voucher) => void,
    db: DrizzleDb = this.db,
    actor: VoucherActor = OWNER,
    /** The `updatedAt` the Owner reviewed, for an activation while approval is required (OCT-324). */
    expectedUpdatedAt: Date | null = null,
  ) {
    return withTenant(db, organizationId, async (tx) => {
      const current = await this.lockVoucher(tx, organizationId, id);
      if (current.status === 'PENDING_APPROVAL')
        throw conflict('The voucher is waiting for approval; withdraw it to make changes');
      if (current.status === 'ARCHIVED')
        throw conflict("This voucher's batch was archived; import its code again to use it");
      // Past its claim window it stays EXPIRED: a status change would only be expired again.
      if (current.status === 'EXPIRED' && patch.status !== undefined)
        throw conflict('This voucher has expired; create a new voucher with a new code instead');
      const merged = { ...current, ...patch };
      validate(merged, current);
      const onChain = current.publishStatus === 'PUBLISHING' || current.publishStatus === 'PUBLISHED';
      if (actor.role === 'DEVELOPER' && onChain)
        throw forbidden('Only an Owner can change a voucher once it is published');
      if (actor.role === 'DEVELOPER' && patch.status === 'PAUSED') throw forbidden('Only an Owner can pause a voucher');
      if (onChain) {
        for (const key of PUBLISHED_FIELDS) {
          if (!sameVoucherField(key, current[key], merged[key])) {
            throw conflict(`${key} cannot change after a voucher has been published; create a new voucher instead`);
          }
        }
      }
      if (merged.totalSupply !== null && merged.totalSupply < current.claimedCount)
        throw conflict('Supply cannot be less than the number already claimed');
      if (merged.status === 'ACTIVE' && expiresTooSoon(merged))
        throw invalid('A voucher must stay valid for at least 24 hours to be activated');
      const depleted = merged.totalSupply !== null && merged.claimedCount >= merged.totalSupply;
      if (patch.status === 'ACTIVE' && depleted) throw conflict('An exhausted voucher cannot be activated');
      const { status: requestedStatus, ...fields } = patch;
      // An edit is audited by field name only (OCT-333); a status change has its own event.
      const current_ = current as Record<string, unknown>;
      const edited = Object.entries(fields)
        .filter(([key, value]) => !sameVoucherField(key, current_[key], value))
        .map(([key]) => key)
        .sort();
      if (edited.length > 0)
        await recordAudit(tx, {
          organizationId,
          action: 'voucher.updated',
          targetType: 'voucher',
          targetId: id,
          changes: { fields: edited },
        });
      if (requestedStatus === 'ACTIVE' && !onChain) {
        await this.refuseClosedCampaign(tx, organizationId, current);
        const activation = await this.activation(tx, organizationId, actor);
        // While approval is required, an Owner's activation is the approval of whatever the draft holds,
        // so it must be the draft they reviewed: a Business Developer may have edited it since.
        if (activation === 'PUBLISH' && actor.role === 'OWNER' && (await this.approvalRequired(tx, organizationId)))
          requireSeen(current, expectedUpdatedAt, OWNER_ACTIVATION_NEEDS_SEEN);
        return activation === 'PUBLISH'
          ? this.queuePublish(tx, current, actor, fields)
          : this.queueApproval(tx, current, actor, fields);
      }
      // DRAFT means an activation in progress here, so it would go ACTIVE when the chain confirms.
      if (requestedStatus === 'DRAFT' && onChain) {
        throw conflict('A published voucher cannot return to DRAFT; pause it instead');
      }
      // A repeat activation while publishing changes nothing: ACTIVE waits for the chain.
      const status =
        requestedStatus === 'ACTIVE' && current.publishStatus === 'PUBLISHING' ? current.status : requestedStatus;
      const [updated] = await tx
        .update(vouchers)
        .set({
          ...fields,
          ...(status ? { status } : {}),
          ...(depleted && current.status !== 'EXPIRED' ? { status: 'DEPLETED' as const } : {}),
          updatedAt: new Date(),
        })
        .where(eq(vouchers.id, id))
        .returning();
      // ACTIVE here is only ever a published voucher resumed; activating a draft took the paths above.
      if (updated.status !== current.status && updated.status === 'PAUSED')
        await recordVoucherEvent(tx, 'voucher.paused', updated);
      if (updated.status !== current.status && updated.status === 'ACTIVE')
        await recordVoucherEvent(tx, 'voucher.activated', updated);
      return updated;
    });
  }

  private async lockVoucher(tx: DrizzleDb, organizationId: string, id: string): Promise<Voucher> {
    const [current] = await tx
      .select()
      .from(vouchers)
      .where(and(eq(vouchers.id, id), eq(vouchers.organizationId, organizationId)))
      .for('update');
    if (!current) throw notFound('Voucher not found');
    return current;
  }

  /**
   * The Owner ends a published voucher now ("End now"): it becomes `EXPIRED`, with when and by whom, and
   * sends `voucher.expired` with `endedEarly`. Claims and grants stop at once: they check the status
   * under the same lock. Its terms on-chain stay as published, and copies already held keep their own
   * deadline. Only a live, paused or sold-out voucher whose terms are on-chain and whose claim window is
   * still open; anything else is refused. Ending one already ended returns it unchanged.
   */
  async endVoucherEarly(organizationId: string, id: string, userId: string, db: DrizzleDb = this.db, now = new Date()) {
    return withTenant(db, organizationId, async (tx) => {
      const current = await this.lockVoucher(tx, organizationId, id);
      // Already ended by the Owner: nothing changes and nothing is sent again.
      if (current.endedEarlyAt) return current;
      const refusal = endRefusal({ ...current, endedEarly: false }, now);
      if (refusal) throw conflict(refusal);
      const [updated] = await tx
        .update(vouchers)
        .set({ status: 'EXPIRED', endedEarlyAt: now, endedEarlyByUserId: userId, updatedAt: now })
        .where(eq(vouchers.id, id))
        .returning();
      await recordVoucherExpired(tx, updated);
      return updated;
    });
  }

  /**
   * The copies of one voucher, by what ending it does to them (`VoucherEndCopies`), and the unused ones
   * bought with points, which `refundUnused` refunds. "Unused" is `AVAILABLE`, with no grant or use in
   * flight, before its own deadline; a copy still settling on-chain counts as `pending`.
   */
  async voucherEndCopies(organizationId: string, voucherId: string, db: DrizzleDb = this.db, now = new Date()) {
    return withTenant(db, organizationId, async (tx) => {
      const rows = await tx
        .select({
          id: voucherOwnerships.id,
          serialCode: voucherOwnerships.serialCode,
          status: voucherOwnerships.status,
          loyaltyTransactionId: voucherOwnerships.loyaltyTransactionId,
          pendingOperationId: voucherOwnerships.pendingOperationId,
          expiresAt: voucherOwnerships.expiresAt,
        })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(and(eq(voucherOwnerships.voucherId, voucherId), eq(vouchers.organizationId, organizationId)));
      return classifyEndCopies(rows, now);
    });
  }

  /** A Business Developer asks an Owner to take a draft live. Only while the organization requires it. */
  async submitVoucher(organizationId: string, id: string, userId: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, async (tx) => {
      const current = await this.lockVoucher(tx, organizationId, id);
      if (current.status === 'PENDING_APPROVAL') throw conflict('The voucher is already waiting for approval');
      if (current.status === 'ARCHIVED')
        throw conflict("This voucher's batch was archived; import its code again to use it");
      if (current.publishStatus === 'PUBLISHING' || current.publishStatus === 'PUBLISHED')
        throw conflict('The voucher is already published');
      if (expiresTooSoon(current)) throw invalid('A voucher must stay valid for at least 24 hours to be activated');
      if (!(await this.approvalRequired(tx, organizationId)))
        throw conflict('This organization does not require approval: activate the voucher instead');
      await this.refuseClosedCampaign(tx, organizationId, current);
      return this.queueApproval(tx, current, { role: 'DEVELOPER', userId });
    });
  }

  /** Back to DRAFT, so it can be edited again. `userId` is whoever withdrew it. */
  async withdrawVoucher(organizationId: string, id: string, userId: string, db: DrizzleDb = this.db) {
    return this.decide(db, organizationId, id, userId, 'WITHDRAWN', null);
  }

  /**
   * An Owner's decision. Approving starts publishing, exactly as activating does, after the same
   * checks, made again now: days may have passed since it was submitted. Rejecting returns it to DRAFT.
   * `approvalRequestId` is the submission the Owner reviewed: one withdrawn and submitted again since
   * is refused, so a decision never lands on terms the Owner hasn't seen (OCT-324).
   */
  async reviewVoucher(
    organizationId: string,
    id: string,
    ownerId: string,
    decision:
      { approve: true; approvalRequestId: string } | { approve: false; approvalRequestId: string; reason: string },
    db: DrizzleDb = this.db,
  ) {
    return decision.approve
      ? this.decide(db, organizationId, id, ownerId, 'APPROVED', decision.approvalRequestId)
      : this.decide(db, organizationId, id, ownerId, 'REJECTED', decision.approvalRequestId, decision.reason);
  }

  private async decide(
    db: DrizzleDb,
    organizationId: string,
    id: string,
    userId: string,
    outcome: 'APPROVED' | 'REJECTED' | 'WITHDRAWN',
    /** The submission an Owner's decision is about; withdrawing takes back whichever one waits. */
    approvalRequestId: string | null,
    reason: string | null = null,
  ) {
    return withTenant(db, organizationId, async (tx) => {
      const current = await this.lockVoucher(tx, organizationId, id);
      if (current.status !== 'PENDING_APPROVAL') throw conflict('The voucher is not waiting for approval');
      const pending = await this.pendingApproval(tx, id);
      if (!pending) throw conflict('The voucher is not waiting for approval');
      if (outcome !== 'WITHDRAWN' && pending.id !== approvalRequestId)
        throw conflict('This voucher was submitted again since you reviewed it; review the new submission');
      if (outcome === 'APPROVED') {
        if (expiresTooSoon(current))
          throw invalid('A voucher must stay valid for at least 24 hours to be activated; reject it instead');
        // Nothing edits a voucher while it waits, so this only guards against a path that would.
        if (pending.snapshot && canonicalJson(pending.snapshot) !== canonicalJson(approvalSnapshot(current)))
          throw conflict('The voucher changed after it was submitted; reject it, or have it submitted again');
        await this.refuseClosedCampaign(tx, organizationId, current);
      }
      await tx
        .update(voucherApprovalRequests)
        .set({ status: outcome, reviewedById: userId, reviewedAt: new Date(), reason })
        .where(and(eq(voucherApprovalRequests.voucherId, id), eq(voucherApprovalRequests.status, 'PENDING')));
      if (outcome === 'APPROVED') return this.queuePublish(tx, current, { role: 'OWNER', userId });
      const [updated] = await tx
        .update(vouchers)
        .set({ status: 'DRAFT', updatedAt: new Date() })
        .where(eq(vouchers.id, id))
        .returning();
      await recordVoucherReturned(tx, updated, pending, outcome, userId, reason);
      return updated;
    });
  }

  /** The submission waiting for a decision, if any (at most one per voucher). Call under the voucher's lock. */
  private async pendingApproval(tx: DrizzleDb, voucherId: string): Promise<VoucherApprovalRequest | undefined> {
    const [row] = await tx
      .select()
      .from(voucherApprovalRequests)
      .where(and(eq(voucherApprovalRequests.voucherId, voucherId), eq(voucherApprovalRequests.status, 'PENDING')));
    return row;
  }

  /** The latest approval request of each voucher, by voucher id. */
  async latestApprovals(
    organizationId: string,
    voucherIds: string[],
    db: DrizzleDb = this.db,
  ): Promise<Map<string, VoucherApprovalRequest>> {
    if (!voucherIds.length) return new Map();
    const rows = await withTenant(db, organizationId, (tx) =>
      tx
        .selectDistinctOn([voucherApprovalRequests.voucherId])
        .from(voucherApprovalRequests)
        .where(
          and(
            eq(voucherApprovalRequests.organizationId, organizationId),
            inArray(voucherApprovalRequests.voucherId, voucherIds),
          ),
        )
        .orderBy(voucherApprovalRequests.voucherId, desc(voucherApprovalRequests.submittedAt)),
    );
    return new Map(rows.map((row) => [row.voucherId, row]));
  }

  /**
   * Runs as the connection's own role (`asOwnRole`): the tenant role can neither read nor lock
   * `organizations` or a member's global user. Called where it is, after the voucher lock, so the
   * lock order (voucher, then organization) and the rule (settling accepted work stays allowed) hold.
   */
  private async requireActiveMember(tx: DrizzleDb, organizationId: string, memberId: string) {
    await asOwnRole(tx, (own) => this.checkActiveMember(own, organizationId, memberId));
  }

  private async checkActiveMember(tx: DrizzleDb, organizationId: string, memberId: string) {
    const [org] = await tx
      .select({ status: organizations.status })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for('share');
    if (!org || org.status !== 'ACTIVE') throw new MemberEligibilityError('FORBIDDEN', 'Organization is not active');
    const [member] = await tx
      .select({ status: organizationCustomers.status, userStatus: customers.status })
      .from(organizationCustomers)
      .innerJoin(customers, eq(customers.id, organizationCustomers.customerId))
      .where(and(eq(organizationCustomers.id, memberId), eq(organizationCustomers.organizationId, organizationId)))
      .for('share');
    if (!member) throw notFound('Member was not found for this organization');
    if (member.status !== 'ACTIVE' || member.userStatus !== 'ACTIVE')
      throw new MemberEligibilityError('FORBIDDEN', 'Member is not active');
  }

  /**
   * Atomically reserve stock and spendable points; only a chain verdict can confirm a paid claim.
   * Throws `RewardsRuleError` or `OperationPayloadConflictError`, which `RewardsService` maps.
   */
  async claimVoucher(
    organizationId: string,
    voucherId: string,
    memberId: string,
    idempotencyKey: string,
    options: { grant?: boolean; reason?: string } = {},
  ): Promise<ClaimVoucherResponse> {
    // Commit cleanup even if the subsequent claim fails its stock/balance checks.
    await withTenant(this.db, organizationId, (tx) =>
      releaseAbandonedPosHolds(tx, { organizationId, organizationEndUserId: memberId }, ABANDONED_POS_HOLD_GRACE_MS, {
        exceptIdempotencyKey: idempotencyKey,
      }),
    );
    return withTenant(this.db, organizationId, async (tx) => {
      await lockIdempotencyKey(tx, organizationId, idempotencyKey);
      const previous = await tx.query.operations.findFirst({
        where: and(eq(operations.tenantId, organizationId), eq(operations.idempotencyKey, idempotencyKey)),
      });
      if (previous && !CLAIM_COMMAND_TYPES.includes(previous.commandType))
        throw new OperationPayloadConflictError(idempotencyKey);
      const { operation, isNew } = await acceptCommand(tx, {
        tenantId: organizationId,
        idempotencyKey,
        commandType: VOUCHER_CLAIM_COMMAND_TYPE,
        payload: { voucherId, memberId, ...(options.grant ? { grant: true } : {}) },
        // A console give is told apart from an API grant, and from a give with another reason, so
        // reusing its key for either answers 409 instead of handing back a copy without that reason.
        ...(options.reason !== undefined
          ? { intent: { voucherId, memberId, grant: true, channel: 'console', reason: options.reason } }
          : {}),
      });
      if (!isNew) return this.resumeClaim(tx, organizationId, operation);

      const voucher = await this.lockClaimableVoucher(tx, organizationId, voucherId, memberId);
      await usedKeyConflict(tx, organizationId, idempotencyKey);
      // A grant gives the voucher whatever its price; the customer spends nothing.
      const pointsCost = options.grant ? 0 : Number(voucher.pointsCost);
      const ownershipId = randomUUID();
      const loyaltyTransactionId =
        pointsCost > 0
          ? await this.holdPoints(tx, { organizationId, memberId, voucher, pointsCost, idempotencyKey, ownershipId })
          : undefined;
      const ownership = await this.issueOwnership(tx, voucher, {
        memberId,
        ownershipId,
        loyaltyTransactionId,
        pendingOperationId: pointsCost > 0 ? undefined : operation.id,
        grant: options.grant,
        giveReason: options.reason,
      });
      // The Owner's give from the console (V3): who gave which copy to whom, by id only. The reason
      // stays on the copy. A retry resumes above, so it is recorded once.
      if (options.grant && options.reason)
        await recordAudit(tx, {
          organizationId,
          action: 'voucher.given',
          targetType: 'voucher',
          targetId: voucherId,
          changes: { voucherOwnershipId: ownership.id, organizationEndUserId: memberId },
        });
      // A claim or an API grant, in the call that asked for it: the copy's own events come later
      // from the worker, with no call, so this row is what ties the copy to its call (Trace).
      else if (hasRequestActor())
        await recordAudit(tx, {
          organizationId,
          action: options.grant ? 'voucher.grant.accepted' : 'voucher.claim.accepted',
          targetType: 'voucher_ownership',
          targetId: ownership.id,
          changes: { voucherId },
        });
      return this.queueClaimCommand(tx, operation.id, ownership, pointsCost);
    });
  }

  /**
   * Gives a customer a used voucher's benefit back as a new voucher of the same kind (OCT-263), such as
   * when the booking it paid for was cancelled in time. The used voucher stays REDEEMED, on-chain too:
   * the new one is a grant, so it needs no Move change. Once per used voucher, and never for a voucher
   * that was itself reissued or whose points were refunded: a refund and a reissue of one voucher
   * serialize on its row lock (catalog, then voucher, as a refund takes them), so only one wins.
   * Spends no points, takes no unit from stock and is outside `perMemberLimit`: the used voucher
   * already holds that unit and that slot. Pausing or depleting the catalog doesn't block it.
   */
  async reissueVoucher(
    organizationId: string,
    usedOwnershipId: string,
    idempotencyKey: string,
    reason: string,
    /** Runs in the reissue's transaction once the new copy exists (role gaps: a dispute closes with it). */
    inTransaction?: (tx: DrizzleDb, newOwnershipId: string) => Promise<void>,
  ): Promise<ClaimVoucherResponse> {
    return withTenant(this.db, organizationId, async (tx) => {
      await lockIdempotencyKey(tx, organizationId, idempotencyKey);
      // RLS keeps another organization's voucher out of sight: it is a 404 like a missing one.
      const found = await tx.query.voucherOwnerships.findFirst({ where: eq(voucherOwnerships.id, usedOwnershipId) });
      if (!found) throw notFound('Voucher not found');
      const previous = await tx.query.operations.findFirst({
        where: and(eq(operations.tenantId, organizationId), eq(operations.idempotencyKey, idempotencyKey)),
      });
      if (
        previous &&
        previous.commandType !== VOUCHER_CLAIM_COMMAND_TYPE &&
        previous.commandType !== VOUCHER_GRANT_COMMAND_TYPE
      )
        throw new OperationPayloadConflictError(idempotencyKey);
      const memberId = found.organizationCustomerId;
      const { operation, isNew } = await acceptCommand(tx, {
        tenantId: organizationId,
        idempotencyKey,
        commandType: VOUCHER_CLAIM_COMMAND_TYPE,
        payload: { voucherId: found.voucherId, memberId, grant: true, reissueOf: usedOwnershipId, reason },
      });
      if (!isNew) return this.resumeClaim(tx, organizationId, operation);

      const [voucher] = await tx.select().from(vouchers).where(eq(vouchers.id, found.voucherId)).for('update');
      if (!voucher) throw notFound('Voucher not found');
      const [used] = await tx
        .select()
        .from(voucherOwnerships)
        .where(eq(voucherOwnerships.id, usedOwnershipId))
        .for('update');
      if (used.reissuedFromOwnershipId) throw conflict('A reissued voucher cannot be reissued again');
      if (used.status !== 'REDEEMED')
        throw conflict(`Only a used voucher can be reissued (current status: ${used.status})`);
      const [live] = await tx
        .select({ serialCode: voucherOwnerships.serialCode })
        .from(voucherOwnerships)
        .where(and(eq(voucherOwnerships.reissuedFromOwnershipId, used.id), ne(voucherOwnerships.status, 'CANCELLED')));
      if (live) throw conflict(`This voucher was already reissued as ${live.serialCode}`);
      if (used.loyaltyTransactionId) {
        const paid = await tx.query.loyaltyTransactions.findFirst({
          where: eq(loyaltyTransactions.id, used.loyaltyTransactionId),
        });
        if (paid?.status === 'REVERSED')
          throw conflict("This voucher's points were refunded, so it cannot be reissued");
      }
      await this.requireActiveMember(tx, organizationId, memberId);
      if (!voucher.suiTermsId) throw invalid('Voucher terms are not published on-chain');
      // Ended early: no new copy of it, as after its window closed by itself.
      if (voucher.endedEarlyAt) throw conflict('This voucher was ended; give the member another voucher instead');
      if (expiresTooSoon(voucher)) throw invalid('Voucher expires too soon to be issued');
      await usedKeyConflict(tx, organizationId, idempotencyKey);

      const ownership = await this.issueOwnership(tx, voucher, {
        memberId,
        ownershipId: randomUUID(),
        pendingOperationId: operation.id,
        reissue: { fromOwnershipId: used.id, reason },
      });
      await recordAudit(tx, {
        organizationId,
        action: 'voucher.reissued',
        targetType: 'voucher_ownership',
        targetId: ownership.id,
        changes: { reissuedFromOwnershipId: used.id, voucherId: voucher.id },
      });
      await inTransaction?.(tx, ownership.id);
      // Reissued outside its dispute (from the member's vouchers): that dispute is fixed too.
      await closeDisputesFixedElsewhere(tx, organizationId, {
        voucherOwnershipId: used.id,
        newOwnershipId: ownership.id,
      });
      return this.queueClaimCommand(tx, operation.id, ownership, 0);
    });
  }

  /** Answers a new claim, grant or reissue, and hands its chain write to the worker. */
  private async queueClaimCommand(
    tx: DrizzleDb,
    operationId: string,
    ownership: typeof voucherOwnerships.$inferSelect,
    pointsCost: number,
  ): Promise<ClaimVoucherResponse> {
    const memberId = ownership.organizationCustomerId;
    const result: ClaimVoucherResponse = {
      voucherOwnershipId: ownership.id,
      refundPolicy: ownership.refundPolicySnapshot,
      voucherId: ownership.voucherId,
      organizationEndUserId: memberId,
      serialCode: ownership.serialCode,
      status: ownership.status,
      pointsDeducted: 0,
      pointsCost,
      transactionId: ownership.loyaltyTransactionId ?? null,
      digest: null,
      transactionBytes: null,
      claimedAt: ownership.claimedAt.toISOString(),
      expiresAt: ownership.expiresAt?.toISOString() ?? null,
      reissuedFromOwnershipId: ownership.reissuedFromOwnershipId,
    };
    await tx
      .update(operations)
      .set({
        commandType: pointsCost > 0 ? VOUCHER_CLAIM_RESERVE_COMMAND_TYPE : VOUCHER_GRANT_COMMAND_TYPE,
        status: 'PENDING',
        payload: {
          voucherId: ownership.voucherId,
          memberId,
          organizationEndUserId: memberId,
          pointsAmount: pointsCost,
          voucherOwnershipId: ownership.id,
          result,
        },
        updatedAt: new Date(),
      })
      .where(eq(operations.id, operationId));
    return result;
  }

  /** A retry under an accepted key: report the claim's current state instead of claiming again. */
  private async resumeClaim(tx: DrizzleDb, organizationId: string, operation: typeof operations.$inferSelect) {
    const saved = operation.payload as { result?: ClaimVoucherResponse };
    if (!saved?.result) throw conflict('Claim has no saved result; inspect the original operation');
    // A caller actively continuing an unsigned claim refreshes its abandonment clock.
    await tx
      .update(operations)
      .set({ updatedAt: new Date() })
      .where(
        and(eq(operations.id, operation.id), eq(operations.status, 'PENDING'), sql`${operations.suiTxDigest} is null`),
      );
    return this.getClaim(organizationId, saved.result.voucherOwnershipId, tx);
  }

  /** Locks the catalog row (stock) and checks this member may claim it now. */
  private async lockClaimableVoucher(tx: DrizzleDb, organizationId: string, voucherId: string, memberId: string) {
    const [voucher] = await tx
      .select()
      .from(vouchers)
      .where(and(eq(vouchers.id, voucherId), eq(vouchers.organizationId, organizationId)))
      .for('update');
    if (!voucher) throw notFound('Voucher not found');
    await this.requireActiveMember(tx, organizationId, memberId);
    const now = new Date();
    if (voucher.status !== 'ACTIVE') throw invalid(`Voucher is not active (current status: ${voucher.status})`);
    if (!voucher.suiTermsId) throw invalid('Voucher terms are not published on-chain');
    if (voucher.startsAt && voucher.startsAt > now) throw invalid('Voucher has not started');
    if (expiresTooSoon(voucher)) throw invalid('Voucher expires too soon to be issued');
    if (voucher.totalSupply !== null && voucher.claimedCount >= voucher.totalSupply)
      throw invalid('Voucher is completely depleted');
    if (voucher.perMemberLimit !== null) {
      // Under the voucher's row lock taken above, so two claims by one member count one after the other.
      // No database constraint backs this: any new path that inserts or revives an ownership must go
      // through this method. Cancelled vouchers (failed, abandoned, or refunded while unused) don't
      // count; used and expired ones do, even when refunded, since refunds keep REDEEMED/EXPIRED. A
      // reissue doesn't: the used voucher it replaces holds the slot.
      const [{ held }] = await tx
        .select({ held: count() })
        .from(voucherOwnerships)
        .where(
          and(
            eq(voucherOwnerships.voucherId, voucherId),
            eq(voucherOwnerships.organizationCustomerId, memberId),
            ne(voucherOwnerships.status, 'CANCELLED'),
            // A reissue replaces a used voucher that is already counted (OCT-263).
            isNull(voucherOwnerships.reissuedFromOwnershipId),
          ),
        );
      if (held >= voucher.perMemberLimit)
        throw conflict(
          `Member has reached this voucher's per-member limit (${voucher.perMemberLimit}); cancelled vouchers don't count`,
        );
    }
    const pointsCost = Number(voucher.pointsCost);
    if (!Number.isSafeInteger(pointsCost) || pointsCost < 0) throw invalid('Voucher points cost is invalid');
    return voucher;
  }

  /** Holds `pointsCost` in `pendingRedemption` behind a PENDING REDEEM; returns that transaction's id. */
  private async holdPoints(
    tx: DrizzleDb,
    params: {
      organizationId: string;
      memberId: string;
      voucher: Voucher;
      pointsCost: number;
      idempotencyKey: string;
      ownershipId: string;
    },
  ) {
    const { organizationId, memberId, voucher, pointsCost } = params;
    // This takes the same ownership lock used by other balance writers before spending.
    await expireDueBuckets(tx, { organizationId, organizationEndUserId: memberId });
    const balance = await tx.query.creditOwnerships.findFirst({
      where: eq(creditOwnerships.organizationCustomerId, memberId),
    });
    if (
      balance &&
      (!Number.isSafeInteger(Number(balance.confirmedBalance)) ||
        !Number.isSafeInteger(Number(balance.pendingRedemption)) ||
        Number(balance.pendingRedemption) < 0 ||
        !Number.isSafeInteger(Number(balance.lifetimeRedeemed) + pointsCost))
    )
      throw invalid('Member balance exceeds supported point precision');
    const available = balance ? Number(balance.confirmedBalance) - Number(balance.pendingRedemption) : 0;
    if (!balance || available < pointsCost)
      throw invalid(insufficientPoints(pointsCost, Math.max(available, 0), Number(balance?.pendingRedemption ?? 0)));
    if (!balance.suiCreditAccountId) throw invalid('Member has no on-chain CreditAccount yet');
    // The ownership lock can wait on another balance writer. Recheck expiry after waiting.
    if (expiresTooSoon(voucher)) throw invalid('Voucher expires too soon to be issued');

    const [transaction] = await tx
      .insert(loyaltyTransactions)
      .values({
        organizationId,
        organizationCustomerId: memberId,
        transactionType: 'REDEEM',
        pointsAmount: pointsCost,
        idempotencyKey: params.idempotencyKey,
        receiptReference: voucherClaimReference(params.ownershipId),
        status: 'PENDING',
        metadata: { voucherId: voucher.id, voucherOwnershipId: params.ownershipId },
      })
      .returning();
    await tx
      .update(creditOwnerships)
      .set({ pendingRedemption: Number(balance.pendingRedemption) + pointsCost, updatedAt: new Date() })
      .where(eq(creditOwnerships.id, balance.id));
    // A paid claim is a redeem: counted against the license month (OCT-329).
    await takeLicenseTransaction(tx, organizationId, transaction.createdAt);
    return transaction.id;
  }

  /** Issues the coupon (RESERVED until the chain confirms) and takes its unit from the catalog, except for a reissue. */
  private async issueOwnership(
    tx: DrizzleDb,
    voucher: Voucher,
    params: {
      memberId: string;
      ownershipId: string;
      loyaltyTransactionId?: string;
      pendingOperationId?: string;
      /** Given by the business (`grantVoucher`) rather than claimed by the member. */
      grant?: boolean;
      /** The Owner's reason, when given from the console (V3). */
      giveReason?: string;
      /** A reissue (OCT-263) takes no unit: the used voucher it replaces already took one. */
      reissue?: { fromOwnershipId: string; reason: string };
    },
  ) {
    // The policy published with the terms, which is what this voucher promised.
    const refundPolicySnapshot = voucher.refundPolicySnapshot ?? { ...DEFAULT_VOUCHER_REFUND_POLICY };
    const [ownership] = await tx
      .insert(voucherOwnerships)
      .values({
        id: params.ownershipId,
        refundPolicySnapshot,
        voucherId: voucher.id,
        organizationCustomerId: params.memberId,
        status: 'RESERVED',
        pendingOperationId: params.pendingOperationId,
        serialCode: `${voucher.code.toUpperCase()}-${randomBytes(8).toString('hex').toUpperCase()}`,
        loyaltyTransactionId: params.loyaltyTransactionId,
        // Provisional: fixed again when it becomes AVAILABLE, which is when the chain issues it. Never
        // after the organization closes (#19).
        ...(await deadlineBeforeClosing(tx, voucher.organizationId, voucherUseDeadline(voucher, new Date()))),
        reissuedFromOwnershipId: params.reissue?.fromOwnershipId,
        reissueReason: params.reissue?.reason,
        giveReason: params.grant ? params.giveReason : undefined,
        // Counted in this campaign for good, wherever the voucher moves later.
        campaignId: voucher.campaignId,
        issuedVia: params.reissue
          ? 'REISSUE'
          : params.loyaltyTransactionId
            ? 'PAID_CLAIM'
            : params.grant
              ? 'GRANT'
              : 'FREE_CLAIM',
      })
      .returning();
    if (params.reissue) return ownership;
    const claimedCount = voucher.claimedCount + 1;
    await tx
      .update(vouchers)
      .set({
        claimedCount,
        status: voucher.totalSupply !== null && claimedCount >= voucher.totalSupply ? 'DEPLETED' : 'ACTIVE',
        updatedAt: new Date(),
      })
      .where(eq(vouchers.id, voucher.id));
    return ownership;
  }

  /** Tenant-scoped persisted state, also used after recovery/indexer settlement. */
  async getClaim(organizationId: string, ownershipId: string, db: DrizzleDb = this.db): Promise<ClaimVoucherResponse> {
    return withTenant(db, organizationId, (tx) => this.readClaim(tx, organizationId, ownershipId));
  }

  private async readClaim(db: DrizzleDb, organizationId: string, ownershipId: string): Promise<ClaimVoucherResponse> {
    const [row] = await db
      .select({
        ownership: voucherOwnerships,
        pointsCost: vouchers.pointsCost,
        transactionStatus: loyaltyTransactions.status,
      })
      .from(voucherOwnerships)
      .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
      .leftJoin(loyaltyTransactions, eq(loyaltyTransactions.id, voucherOwnerships.loyaltyTransactionId))
      .where(and(eq(voucherOwnerships.id, ownershipId), eq(vouchers.organizationId, organizationId)));
    if (!row) throw notFound('Voucher claim not found');
    const o = row.ownership;
    return {
      voucherOwnershipId: o.id,
      refundPolicy: o.refundPolicySnapshot,
      voucherId: o.voucherId,
      organizationEndUserId: o.organizationCustomerId,
      serialCode: o.serialCode,
      status: o.status,
      pointsCost: o.loyaltyTransactionId ? Number(row.pointsCost) : 0,
      pointsDeducted: row.transactionStatus === 'CONFIRMED' ? Number(row.pointsCost) : 0,
      transactionId: o.loyaltyTransactionId,
      digest: null,
      transactionBytes: null,
      claimedAt: o.claimedAt.toISOString(),
      expiresAt: o.expiresAt?.toISOString() ?? null,
      reissuedFromOwnershipId: o.reissuedFromOwnershipId,
    };
  }

  /** A voucher with its catalog row, for the chain worker and the indexer. */
  async findOwnershipWithVoucher(voucherOwnershipId: string) {
    return withTenantOf(
      this.db,
      (db) => tenantOf.voucherOwnership(db, voucherOwnershipId),
      (tx) =>
        tx.query.voucherOwnerships.findFirst({
          where: eq(voucherOwnerships.id, voucherOwnershipId),
          with: { voucher: true },
        }),
      () => undefined,
    );
  }

  private async operationKey(tx: DrizzleDb, operationId: string | null) {
    if (!operationId) return null;
    const operation = await tx.query.operations.findFirst({ where: eq(operations.id, operationId) });
    return operation ? { tenantId: operation.tenantId, idempotencyKey: operation.idempotencyKey } : null;
  }

  /**
   * The chain recorded a grant or free claim. Returns the command to settle, or null when the voucher
   * is not waiting for this. `issuedAt` is the event's `issued_at_ms`: the voucher's own deadline
   * counts from it, as the chain's does, however late this confirmation runs.
   */
  async confirmVoucherGrant(params: ConfirmVoucherGrantParams, db: DrizzleDb = this.db) {
    return withTenantOf(
      db,
      (lookup) => tenantOf.voucherOwnership(lookup, params.voucherOwnershipId),
      (tx) => this.settleGrant(tx, params),
      () => null,
    );
  }

  private async settleGrant(tx: DrizzleDb, params: ConfirmVoucherGrantParams) {
    const [ownership] = await tx
      .select()
      .from(voucherOwnerships)
      .where(eq(voucherOwnerships.id, params.voucherOwnershipId))
      .for('update');
    if (!ownership || ownership.status !== 'RESERVED' || ownership.loyaltyTransactionId) return null;
    const key = await this.operationKey(tx, ownership.pendingOperationId);
    const voucher = await tx.query.vouchers.findFirst({ where: eq(vouchers.id, ownership.voucherId) });
    // The foreign key keeps the catalog row; failing loudly beats a TypeError mid-settlement.
    if (!voucher) throw new Error(`voucher ${ownership.voucherId} of ownership ${ownership.id} is missing`);
    const [updated] = await tx
      .update(voucherOwnerships)
      .set({
        status: 'AVAILABLE',
        pendingOperationId: null,
        // Never after the organization closes (#19).
        ...(await deadlineBeforeClosing(tx, voucher.organizationId, voucherUseDeadline(voucher, params.issuedAt))),
        updatedAt: new Date(),
      })
      .where(eq(voucherOwnerships.id, ownership.id))
      .returning();
    await recordEvent(tx, {
      organizationId: voucher.organizationId,
      type: 'voucher.granted',
      payload: {
        voucherOwnershipId: updated.id,
        voucherId: updated.voucherId,
        organizationEndUserId: updated.organizationCustomerId,
        serialCode: updated.serialCode,
        status: updated.status,
        expiresAt: updated.expiresAt?.toISOString() ?? null,
        blockchainDigest: params.digest,
        ...(updated.reissuedFromOwnershipId ? { reissuedFromOwnershipId: updated.reissuedFromOwnershipId } : {}),
      },
    });
    return { key };
  }

  /**
   * A grant definitively failed on-chain: the voucher is cancelled and its unit returns to the catalog.
   * A reissue took no unit, so it returns none; cancelling it lets the used voucher be reissued again.
   */
  async failVoucherGrant(voucherOwnershipId: string) {
    await withTenantOf(
      this.db,
      (db) => tenantOf.voucherOwnership(db, voucherOwnershipId),
      (tx) => this.cancelGrant(tx, voucherOwnershipId),
      () => undefined,
    );
  }

  private async cancelGrant(tx: DrizzleDb, voucherOwnershipId: string) {
    const found = await tx.query.voucherOwnerships.findFirst({ where: eq(voucherOwnerships.id, voucherOwnershipId) });
    if (!found) return;
    await tx.select({ id: vouchers.id }).from(vouchers).where(eq(vouchers.id, found.voucherId)).for('update');
    const [cancelled] = await tx
      .update(voucherOwnerships)
      .set({ status: 'CANCELLED', pendingOperationId: null, updatedAt: new Date() })
      .where(and(eq(voucherOwnerships.id, voucherOwnershipId), eq(voucherOwnerships.status, 'RESERVED')))
      .returning();
    if (cancelled && !cancelled.reissuedFromOwnershipId) await returnVoucherUnit(tx, found.voucherId);
  }

  /**
   * Accepts a request to use one or several vouchers of one customer, and blocks their refunds until
   * it settles. Nothing is marked used here: only the customer's signature can do that. One operation
   * covers every voucher, so one digest settles them all. A retry under the same key reports the same
   * use. Serials are resolved and locked in `serialCode` order, so two requests sharing a voucher
   * queue up instead of deadlocking; with several, each error names its serial.
   */
  async reserveVoucherUse(params: {
    organizationId: string;
    serialCodes: string[];
    idempotencyKey: string;
    orderReference?: string;
  }) {
    const serials = [...params.serialCodes].sort();
    const named = (message: string, serial: string) => (serials.length > 1 ? `${message}: ${serial}` : message);
    return withTenant(this.db, params.organizationId, async (tx) => {
      await lockIdempotencyKey(tx, params.organizationId, params.idempotencyKey);
      const found: Array<typeof voucherOwnerships.$inferSelect> = [];
      for (const serial of serials) {
        const ownership = await tx.query.voucherOwnerships.findFirst({
          where: eq(voucherOwnerships.serialCode, serial),
        });
        if (!ownership) throw notFound(named('Voucher serial not found', serial));
        found.push(ownership);
      }
      const items: Array<{
        ownership: typeof voucherOwnerships.$inferSelect;
        voucher: typeof vouchers.$inferSelect;
      }> = [];
      for (const ownership of found) {
        const [voucher] = await tx
          .select()
          .from(vouchers)
          .where(and(eq(vouchers.id, ownership.voucherId), eq(vouchers.organizationId, params.organizationId)))
          .for('share');
        if (!voucher) throw notFound(named('Voucher serial not found', ownership.serialCode));
        items.push({ ownership, voucher });
      }
      const customer = found[0].organizationCustomerId;
      if (found.some((ownership) => ownership.organizationCustomerId !== customer))
        throw invalid('All vouchers of one use must belong to the same customer');
      await this.requireActiveMember(tx, params.organizationId, customer);
      for (const item of items) {
        const [locked] = await tx
          .select()
          .from(voucherOwnerships)
          .where(eq(voucherOwnerships.id, item.ownership.id))
          .for('update');
        item.ownership = locked;
      }
      const ids = items.map((item) => item.ownership.id);
      // One voucher keeps the payload it always had, so its idempotent replays hash the same.
      const payload: Record<string, unknown> =
        ids.length === 1
          ? { voucherOwnershipId: ids[0], organizationEndUserId: customer }
          : { voucherOwnershipIds: ids, organizationEndUserId: customer };
      if (params.orderReference !== undefined) payload.orderReference = params.orderReference;
      const { operation, isNew } = await acceptCommand(tx, {
        tenantId: params.organizationId,
        idempotencyKey: params.idempotencyKey,
        commandType: VOUCHER_USE_COMMAND_TYPE,
        payload,
      });
      if (operation.commandType !== VOUCHER_USE_COMMAND_TYPE)
        throw new OperationPayloadConflictError(params.idempotencyKey);
      if (!isNew) {
        if (operation.status === 'PENDING' && !operation.suiTxDigest) {
          // The caller is still working on it: restart its abandonment clock.
          await tx.update(operations).set({ updatedAt: new Date() }).where(eq(operations.id, operation.id));
        }
        return { items, operation, isNew };
      }

      for (const { ownership, voucher } of items) {
        if (ownership.status !== 'AVAILABLE')
          throw invalid(named(`Voucher cannot be used; status is currently ${ownership.status}`, ownership.serialCode));
        if (ownership.expiresAt && ownership.expiresAt.getTime() <= Date.now())
          throw invalid(named('Voucher has expired', ownership.serialCode));
        if (!voucher.suiTermsId)
          throw invalid(named('This voucher has no on-chain record to use', ownership.serialCode));
      }
      const replacedHere = new Set<string>();
      for (const { ownership } of items) {
        if (!ownership.pendingOperationId || replacedHere.has(ownership.pendingOperationId)) continue;
        // A use nobody signed can't land once it is FAILED, so a new attempt replaces it, and frees
        // every voucher it held. One already submitted has an outcome to wait for.
        const [replaced] = await tx
          .update(operations)
          .set({ status: 'FAILED', errorMessage: 'Replaced by a new voucher use', updatedAt: new Date() })
          .where(
            and(
              eq(operations.id, ownership.pendingOperationId),
              eq(operations.status, 'PENDING'),
              isNull(operations.suiTxDigest),
            ),
          )
          .returning({ id: operations.id });
        if (!replaced) throw conflict(named('Another use of this voucher is still in progress', ownership.serialCode));
        replacedHere.add(replaced.id);
        // The replaced use may have held vouchers this one doesn't: they are free again too.
        await tx
          .update(voucherOwnerships)
          .set({ pendingOperationId: null, updatedAt: new Date() })
          .where(eq(voucherOwnerships.pendingOperationId, replaced.id));
      }
      await tx
        .update(voucherOwnerships)
        .set({ pendingOperationId: operation.id, updatedAt: new Date() })
        .where(inArray(voucherOwnerships.id, ids));
      // Each copy's use, in the call that asked for it: the chain confirms it later, with no call.
      if (hasRequestActor())
        for (const { ownership, voucher } of items)
          await recordAudit(tx, {
            organizationId: params.organizationId,
            action: 'voucher.use.accepted',
            targetType: 'voucher_ownership',
            targetId: ownership.id,
            changes: { voucherId: voucher.id },
          });
      return { items, operation, isNew };
    });
  }

  /**
   * The chain marked this voucher used, so PostgreSQL follows, whoever sent the transaction. Exactly
   * one AVAILABLE -> REDEEMED transition queues `voucher.redeemed`. Returns null only when the voucher
   * was already taken back here, which `ChainOutcomeReconciler`'s logs surface for a human.
   */
  async confirmVoucherUse(params: { voucherOwnershipId: string; digest: string }, db: DrizzleDb = this.db) {
    return withTenantOf(
      db,
      (lookup) => tenantOf.voucherOwnership(lookup, params.voucherOwnershipId),
      (tx) => this.settleUse(tx, params),
      () => null,
    );
  }

  private async settleUse(tx: DrizzleDb, params: { voucherOwnershipId: string; digest: string }) {
    const found = await tx.query.voucherOwnerships.findFirst({
      where: eq(voucherOwnerships.id, params.voucherOwnershipId),
    });
    if (!found) return null;
    const [voucher] = await tx.select().from(vouchers).where(eq(vouchers.id, found.voucherId)).for('share');
    const [ownership] = await tx
      .select()
      .from(voucherOwnerships)
      .where(eq(voucherOwnerships.id, found.id))
      .for('update');
    const command = ownership.pendingOperationId
      ? await tx.query.operations.findFirst({ where: eq(operations.id, ownership.pendingOperationId) })
      : undefined;
    const key = command ? { tenantId: command.tenantId, idempotencyKey: command.idempotencyKey } : null;
    if (ownership.status === 'REDEEMED') return { ownership, voucher, key, applied: false };
    if (ownership.status !== 'AVAILABLE') return null;
    const { orderReference } = (command?.payload ?? {}) as { orderReference?: string };
    const [updated] = await tx
      .update(voucherOwnerships)
      .set({ status: 'REDEEMED', redeemedAt: new Date(), pendingOperationId: null, updatedAt: new Date() })
      .where(eq(voucherOwnerships.id, ownership.id))
      .returning();
    await recordEvent(tx, {
      organizationId: voucher.organizationId,
      type: 'voucher.redeemed',
      payload: {
        voucherOwnershipId: updated.id,
        voucherId: updated.voucherId,
        organizationEndUserId: updated.organizationCustomerId,
        serialCode: updated.serialCode,
        status: updated.status,
        redeemedAt: updated.redeemedAt!.toISOString(),
        voucherTitle: voucher.title,
        discountType: voucher.discountType,
        discountValue: voucher.discountValue,
        blockchainDigest: params.digest,
        orderReference: orderReference ?? null,
      },
    });
    return { ownership: updated, voucher, key, applied: true };
  }

  /**
   * Ends a use that will not land: the voucher stays AVAILABLE and refunds are allowed again.
   * With `onlyIfUnsubmitted` it yields to a finalize that already pinned a digest, and returns false.
   */
  async failVoucherUse(params: { operationId: string; voucherOwnershipIds: string[]; onlyIfUnsubmitted?: boolean }) {
    return withTenantOf(
      this.db,
      (db) => tenantOf.operation(db, params.operationId),
      (tx) => this.releaseUse(tx, params),
      () => false,
    );
  }

  /**
   * The business cancels a prepared voucher use the customer hasn't signed (role gaps, Hiếu
   * 2026-12-21): its vouchers are free at once, as when an unsigned use is abandoned. Taken only while
   * the command is PENDING with no recorded digest, under its row lock, so a finalize after it is
   * refused before anything is sent (`recordSubmitDigestForCommand` needs it open). Returns the
   * command, or throws `HoldCancelError`.
   */
  async cancelVoucherUse(params: { organizationId: string; idempotencyKey: string; by?: CancelledBy }) {
    return withTenant(this.db, params.organizationId, async (tx) => {
      const [command] = await tx
        .select()
        .from(operations)
        .where(
          and(
            eq(operations.tenantId, params.organizationId),
            eq(operations.idempotencyKey, params.idempotencyKey),
            eq(operations.commandType, VOUCHER_USE_COMMAND_TYPE),
          ),
        )
        .for('update');
      if (!command) throw new HoldCancelError('NOT_FOUND');
      // Cancelled already, by either side: the same answer.
      if (command.status === 'FAILED' && cancelledByOf(command.errorMessage))
        return { operation: command, replayed: true };
      if (command.suiTxDigest && command.status !== 'FAILED') throw new HoldCancelError('SIGNED');
      if (command.status !== 'PENDING') throw new HoldCancelError('SETTLED', command.status);
      await this.releaseUse(tx, {
        operationId: command.id,
        voucherOwnershipIds: voucherUseOwnershipIds(command.payload),
        onlyIfUnsubmitted: true,
      });
      const [cancelled] = await tx
        .update(operations)
        .set({ status: 'FAILED', errorMessage: CANCELLED_BY[params.by ?? 'BUSINESS'], updatedAt: new Date() })
        .where(eq(operations.id, command.id))
        .returning();
      return { operation: cancelled, replayed: false };
    });
  }

  private async releaseUse(
    tx: DrizzleDb,
    params: { operationId: string; voucherOwnershipIds: string[]; onlyIfUnsubmitted?: boolean },
  ) {
    const [command] = await tx.select().from(operations).where(eq(operations.id, params.operationId)).for('update');
    if (!command) return false;
    if (params.onlyIfUnsubmitted && command.suiTxDigest) return false;
    await tx
      .update(voucherOwnerships)
      .set({ pendingOperationId: null, updatedAt: new Date() })
      .where(
        and(
          inArray(voucherOwnerships.id, params.voucherOwnershipIds),
          eq(voucherOwnerships.pendingOperationId, params.operationId),
        ),
      );
    return true;
  }

  async listOwnershipsByMember(organizationId: string, organizationEndUserId: string) {
    return withTenant(this.db, organizationId, (tx) =>
      tx.query.voucherOwnerships.findMany({
        where: eq(voucherOwnerships.organizationCustomerId, organizationEndUserId),
        with: { voucher: true },
        orderBy: [desc(voucherOwnerships.claimedAt)],
      }),
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Voucher batches (OCT-303)
  // ---------------------------------------------------------------------------------------------

  /**
   * Writes a batch's items in one transaction, each in its own savepoint, so a crash leaves no half
   * batch. Items arrive already checked (`checkBatchItems` turns every rule error into that item's
   * `error` before the database), so nothing here is expected to throw; if something does, the whole
   * call fails and nothing is written. Items run in `code` order, so two batches touching
   * the same codes lock them in the same order and cannot deadlock. The batch row is written first
   * (the vouchers' key needs it) and removed again when no item landed in it, so a sync that brings
   * nothing new leaves no empty batch. `dryRun` reads and classifies, but writes nothing.
   */
  async createVoucherBatch(
    organizationId: string,
    items: VoucherBatchWrite[],
    creator: VoucherActor,
    dryRun: boolean,
    name: string | null,
    db: DrizzleDb = this.db,
    campaignId: string | null = null,
  ): Promise<{ batch: VoucherBatch | null; results: VoucherBatchWriteResult[] }> {
    return withTenant(db, organizationId, async (tx) => {
      // Checked on a dry run too, so a preview reports a closed campaign before the real call.
      if (campaignId) await this.lockCampaignForVouchers(tx, organizationId, campaignId);
      let batch: VoucherBatch | null = null;
      if (!dryRun) {
        [batch] = await tx
          .insert(voucherImportBatches)
          .values({
            organizationId,
            name,
            source: creator.role === 'CREDENTIAL' ? 'API' : 'CONSOLE',
            createdByUserId: creator.role === 'CREDENTIAL' ? null : (creator.userId ?? null),
            createdByCredentialId: creator.role === 'CREDENTIAL' ? creator.credentialId : null,
          })
          .returning();
      }
      const results: VoucherBatchWriteResult[] = [];
      for (const item of [...items].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))) {
        results.push(await tx.transaction((sp) => this.writeBatchItem(sp, organizationId, item, batch, campaignId)));
      }
      results.sort((a, b) => a.index - b.index);
      const landed = results.some(
        (r) => r.kind === 'created' || r.kind === 'replaced' || (r.kind === 'unchanged' && r.moved),
      );
      if (batch && !landed) {
        await tx.delete(voucherImportBatches).where(eq(voucherImportBatches.id, batch.id));
        batch = null;
      }
      return { batch, results };
    });
  }

  private async writeBatchItem(
    tx: DrizzleDb,
    organizationId: string,
    item: VoucherBatchWrite,
    batch: VoucherBatch | null,
    campaignId: string | null,
  ): Promise<VoucherBatchWriteResult> {
    // No batch row means a dry run: read and classify, write nothing.
    let stored = await this.voucherByCode(tx, organizationId, item.code, batch !== null);
    if (!stored) {
      if (!batch) return { index: item.index, kind: 'created', voucher: null };
      const [created] = await tx
        .insert(vouchers)
        .values({
          ...item.values,
          organizationId,
          code: item.code,
          status: 'DRAFT',
          importBatchId: batch.id,
          campaignId,
          createdByUserId: batch.createdByUserId,
          createdByCredentialId: batch.createdByCredentialId,
        })
        .onConflictDoNothing({ target: [vouchers.organizationId, vouchers.code] })
        .returning();
      if (created) {
        await recordVoucherEvent(tx, 'voucher.created', created);
        return { index: item.index, kind: 'created', voucher: created };
      }
      // Another batch inserted this code since the read above: classify against its voucher.
      stored = await this.voucherByCode(tx, organizationId, item.code, true);
      if (!stored) throw conflict(`Voucher code ${item.code} changed while the batch was written; try again`);
    }
    const differences = item.compare(stored);
    // Only an ARCHIVED voucher (a draft of an archived batch, never published) gives its code up to a
    // new batch. Its status is on the locked row itself, so nothing else needs reading or locking.
    const released = stored.status === 'ARCHIVED';
    if (!released) {
      return differences.length
        ? { index: item.index, kind: 'conflict', voucher: stored, differences }
        : { index: item.index, kind: 'unchanged', voucher: stored, moved: false };
    }
    if (!batch) {
      return differences.length
        ? { index: item.index, kind: 'replaced', voucher: stored, differences }
        : { index: item.index, kind: 'unchanged', voucher: stored, moved: true };
    }
    const [updated] = await tx
      .update(vouchers)
      .set({
        ...(differences.length
          ? // The terms never reached the chain, so nothing of the old attempt is kept. The file's
            // terms are this batch's creator's now.
            {
              ...item.values,
              publishStatus: 'NOT_PUBLISHED' as const,
              refundPolicySnapshot: null,
              suiTermsId: null,
              createdByUserId: batch.createdByUserId,
              createdByCredentialId: batch.createdByCredentialId,
              activatedByUserId: null,
              activatedByCredentialId: null,
              activatedAt: null,
            }
          : {}),
        status: 'DRAFT',
        importBatchId: batch.id,
        // Brought back as a new voucher: it joins the batch's campaign, and a batch naming none
        // clears the old one, so the old campaign's bulk actions no longer reach it.
        campaignId,
        updatedAt: new Date(),
      })
      .where(eq(vouchers.id, stored.id))
      .returning();
    // An archived code imported again is a new voucher to anyone following the catalog.
    await recordVoucherEvent(tx, 'voucher.created', updated);
    return differences.length
      ? { index: item.index, kind: 'replaced', voucher: updated, differences }
      : { index: item.index, kind: 'unchanged', voucher: updated, moved: true };
  }

  private async voucherByCode(tx: DrizzleDb, organizationId: string, code: string, lock: boolean) {
    const query = tx
      .select()
      .from(vouchers)
      .where(and(eq(vouchers.organizationId, organizationId), eq(vouchers.code, code)));
    const [row] = lock ? await query.for('update') : await query;
    return row;
  }

  /**
   * Runs `act` on each voucher matching `members`, in `code` order (the order other batch writes lock
   * them in), each in its own savepoint. A rule error (`RewardsRuleError`) on one voucher is that
   * voucher's `failed` result; anything else aborts the call. The one loop behind every bulk action,
   * whether its vouchers are a batch's or a campaign's (OCT-340): only `members` differs.
   */
  private async eachVoucherWhere(
    tx: DrizzleDb,
    organizationId: string,
    members: SQL,
    act: (tx: DrizzleDb, current: Voucher) => Promise<VoucherBatchActionRow>,
  ): Promise<VoucherBatchActionRow[]> {
    const ids = await tx
      .select({ id: vouchers.id })
      .from(vouchers)
      .where(and(eq(vouchers.organizationId, organizationId), members))
      .orderBy(asc(vouchers.code));
    const results: VoucherBatchActionRow[] = [];
    for (const { id } of ids) {
      results.push(
        await tx.transaction(async (sp) => {
          const current = await this.lockVoucher(sp, organizationId, id);
          try {
            return await sp.transaction((step) => act(step, current));
          } catch (error) {
            if (!(error instanceof RewardsRuleError)) throw error;
            return { voucher: current, outcome: 'failed' as const, reason: error.message };
          }
        }),
      );
    }
    return results;
  }

  /**
   * `eachVoucherWhere` over the batch's vouchers, after locking the batch row, so an archive cannot
   * race it. `refuseArchived` is the 409 for actions an archived batch no longer allows.
   */
  private async eachBatchVoucher(
    organizationId: string,
    batchId: string,
    db: DrizzleDb,
    refuseArchived: string | null,
    act: (tx: DrizzleDb, current: Voucher) => Promise<VoucherBatchActionRow>,
    prepare?: (tx: DrizzleDb, batch: VoucherBatch) => Promise<VoucherBatch>,
  ): Promise<{ batch: VoucherBatch; results: VoucherBatchActionRow[] }> {
    return withTenant(db, organizationId, async (tx) => {
      const locked = await this.lockBatch(tx, organizationId, batchId);
      if (refuseArchived && locked.archivedAt) throw conflict(refuseArchived);
      const batch = prepare ? await prepare(tx, locked) : locked;
      const results = await this.eachVoucherWhere(tx, organizationId, eq(vouchers.importBatchId, batchId), act);
      return { batch, results };
    });
  }

  /**
   * `eachVoucherWhere` over the campaign's vouchers (OCT-340), after locking the campaign row FOR SHARE,
   * so it cannot be ended or archived meanwhile. `refuseClosed` is the 409 for actions an ENDED or
   * ARCHIVED campaign no longer allows. Another organization's campaign is not found.
   */
  private async eachCampaignVoucher(
    organizationId: string,
    campaignId: string,
    db: DrizzleDb,
    refuseClosed: string | null,
    act: (tx: DrizzleDb, current: Voucher) => Promise<VoucherBatchActionRow>,
  ): Promise<VoucherBatchActionRow[]> {
    return withTenant(db, organizationId, async (tx) => {
      const [campaign] = await tx
        .select({ status: campaigns.status, endsAt: campaigns.endsAt })
        .from(campaigns)
        .where(and(eq(campaigns.organizationId, organizationId), eq(campaigns.id, campaignId)))
        .for('share');
      if (!campaign) throw notFound('Campaign not found');
      // A window that is over counts as closed even before the sweep or a read ends it (OCT-343).
      if (refuseClosed && campaignClosed(campaign)) throw conflict(refuseClosed);
      return this.eachVoucherWhere(tx, organizationId, eq(vouchers.campaignId, campaignId), act);
    });
  }

  /**
   * One voucher's part of a bulk activation, with the same checks and the same paths as activating it
   * on its own (`queuePublish`, or `queueApproval` when the organization requires approval and `actor`
   * is not an Owner). An Owner's activation also approves the vouchers waiting for approval. An Owner
   * decides only on what they reviewed (OCT-324): `seen` holds each voucher's `updatedAt` as they saw
   * it, and a waiting voucher, or (while approval is required) a draft, that changed since or isn't in
   * it is `failed`, with the reason. Vouchers already published or publishing, and waiting ones for
   * anyone but an Owner, are `skipped`, which makes calling it again safe.
   */
  private activateEach(organizationId: string, actor: VoucherActor, seen: ReadonlyMap<string, Date> | null) {
    return async (tx: DrizzleDb, current: Voucher): Promise<VoucherBatchActionRow> => {
      // An Owner is the approver (OCT-59): activating a reviewed batch approves what waits in it, the
      // way approving one voucher does (the same checks, then publishing). Anyone else skips it.
      if (current.status === 'PENDING_APPROVAL') {
        if (actor.role !== 'OWNER' || !actor.userId) return { voucher: current, outcome: 'skipped', reason: null };
        requireSeen(current, seen?.get(current.id), NOT_REVIEWED_IN_BATCH);
        // Unchanged since the Owner saw it, so the submission waiting now is the one they reviewed.
        const pending = await this.pendingApproval(tx, current.id);
        const voucher = await this.reviewVoucher(
          organizationId,
          current.id,
          actor.userId,
          { approve: true, approvalRequestId: pending?.id ?? '' },
          tx,
        );
        return { voucher, outcome: 'publishing', reason: null };
      }
      if (!neverPublished(current)) return { voucher: current, outcome: 'skipped', reason: null };
      const required = await this.approvalRequired(tx, organizationId);
      // While approval is required, an Owner's activation approves the draft as it is now.
      if (required && actor.role === 'OWNER') requireSeen(current, seen?.get(current.id), NOT_REVIEWED_IN_BATCH);
      if (expiresTooSoon(current)) throw invalid('A voucher must stay valid for at least 24 hours to be activated');
      if (current.totalSupply !== null && current.claimedCount >= current.totalSupply)
        throw conflict('An exhausted voucher cannot be activated');
      await this.refuseClosedCampaign(tx, organizationId, current);
      // Like `activation`, but a Business Developer is queued, not refused: a batch's activation is
      // its submission when approval is required (OCT-59).
      const queue = actor.role !== 'OWNER' && required;
      if (queue)
        return { voucher: await this.queueApproval(tx, current, actor), outcome: 'pendingApproval', reason: null };
      const queued = await this.queuePublish(tx, current, actor);
      if (current.status !== 'PAUSED') return { voucher: queued, outcome: 'publishing', reason: null };
      // Paused while its publish failed: publishing again keeps the Owner's pause, as `setPublished` does.
      const [voucher] = await tx
        .update(vouchers)
        .set({ status: 'PAUSED', updatedAt: new Date() })
        .where(eq(vouchers.id, current.id))
        .returning();
      return { voucher, outcome: 'publishing', reason: null };
    };
  }

  /**
   * One voucher's part of a bulk pause (`PAUSED`) or resume (`ACTIVE`), through `updateVoucher`, so it
   * gets the checks and rules of pausing or resuming it alone (only an Owner or an API key may pause;
   * resuming needs no approval). Pausing takes ACTIVE vouchers, and ones still publishing (they stay
   * paused once live); resuming takes PAUSED ones already published. Others are `skipped`.
   */
  private pauseEach(organizationId: string, paused: boolean, actor: VoucherActor) {
    return async (tx: DrizzleDb, current: Voucher): Promise<VoucherBatchActionRow> => {
      const applies = paused
        ? current.status === 'ACTIVE' || (current.status === 'DRAFT' && current.publishStatus === 'PUBLISHING')
        : current.status === 'PAUSED' && current.publishStatus === 'PUBLISHED';
      if (!applies) return { voucher: current, outcome: 'skipped', reason: null };
      const voucher = await this.updateVoucher(
        organizationId,
        current.id,
        { status: paused ? 'PAUSED' : 'ACTIVE' },
        () => undefined,
        tx,
        actor,
      );
      return { voucher, outcome: paused ? 'paused' : 'resumed', reason: null };
    };
  }

  /**
   * One voucher's part of a bulk archive: one that never went live becomes `ARCHIVED`, so it can't be
   * edited, submitted, approved or claimed any more: a draft directly, and one waiting for approval
   * once its request is withdrawn (`reason`; the reviewer is the user who archived it, `null` for an
   * API key). Vouchers that are publishing or live are `skipped`: archiving doesn't stop claims,
   * pausing does. Re-importing an archived voucher's code brings it back as a DRAFT.
   */
  private archiveEach(actor: VoucherActor, reason: string) {
    const reviewer = actor.role === 'CREDENTIAL' ? null : (actor.userId ?? null);
    return async (tx: DrizzleDb, current: Voucher): Promise<VoucherBatchActionRow> => {
      if (current.status === 'PENDING_APPROVAL') {
        await tx
          .update(voucherApprovalRequests)
          .set({ status: 'WITHDRAWN', reviewedById: reviewer, reviewedAt: new Date(), reason })
          .where(and(eq(voucherApprovalRequests.voucherId, current.id), eq(voucherApprovalRequests.status, 'PENDING')));
      } else if (!neverPublished(current)) {
        return { voucher: current, outcome: 'skipped', reason: null };
      }
      const [voucher] = await tx
        .update(vouchers)
        .set({ status: 'ARCHIVED', updatedAt: new Date() })
        .where(eq(vouchers.id, current.id))
        .returning();
      // One waiting for approval leaves the queue here too: `voucher.archived`, not `voucher.returned`.
      await recordVoucherEvent(tx, 'voucher.archived', voucher);
      return { voucher, outcome: 'archived', reason: null };
    };
  }

  /** `activateEach` over the batch. The program check belongs to the caller (a 422 for the whole call). */
  async activateVoucherBatch(
    organizationId: string,
    batchId: string,
    actor: VoucherActor,
    db: DrizzleDb = this.db,
    seen: ReadonlyMap<string, Date> | null = null,
  ) {
    return this.eachBatchVoucher(
      organizationId,
      batchId,
      db,
      'This batch is archived and can no longer be activated',
      this.activateEach(organizationId, actor, seen),
    );
  }

  /** `pauseEach` over the batch. Archiving doesn't stop claims, so this works on an archived batch too. */
  async setVoucherBatchPaused(
    organizationId: string,
    batchId: string,
    paused: boolean,
    actor: VoucherActor,
    db: DrizzleDb = this.db,
  ) {
    return this.eachBatchVoucher(organizationId, batchId, db, null, this.pauseEach(organizationId, paused, actor));
  }

  /**
   * One-way. Marks the batch archived (hidden from the default list, can't be activated), then
   * `archiveEach` over its vouchers ("Batch archived"). Archiving again only reports.
   */
  async archiveVoucherBatch(organizationId: string, batchId: string, actor: VoucherActor, db: DrizzleDb = this.db) {
    return this.eachBatchVoucher(
      organizationId,
      batchId,
      db,
      null,
      this.archiveEach(actor, 'Batch archived'),
      async (tx, batch) => {
        if (batch.archivedAt) return batch;
        const [archived] = await tx
          .update(voucherImportBatches)
          .set({ archivedAt: new Date() })
          .where(eq(voucherImportBatches.id, batch.id))
          .returning();
        return archived;
      },
    );
  }

  /**
   * `activateEach` over every voucher of the campaign (OCT-340), refused once it is ENDED or ARCHIVED, or once its window is over (OCT-343).
   * The program check belongs to the caller.
   */
  async activateCampaignVouchers(
    organizationId: string,
    campaignId: string,
    actor: VoucherActor,
    db: DrizzleDb = this.db,
    seen: ReadonlyMap<string, Date> | null = null,
  ) {
    return this.eachCampaignVoucher(
      organizationId,
      campaignId,
      db,
      'This campaign is closed and its vouchers can no longer be activated',
      this.activateEach(organizationId, actor, seen),
    );
  }

  /** `pauseEach` over every voucher of the campaign, whatever its status. */
  async setCampaignVouchersPaused(
    organizationId: string,
    campaignId: string,
    paused: boolean,
    actor: VoucherActor,
    db: DrizzleDb = this.db,
  ) {
    return this.eachCampaignVoucher(
      organizationId,
      campaignId,
      db,
      null,
      this.pauseEach(organizationId, paused, actor),
    );
  }

  /** `archiveEach` over every voucher of the campaign ("Campaign vouchers archived"). The campaign itself is unchanged. */
  async archiveCampaignVouchers(
    organizationId: string,
    campaignId: string,
    actor: VoucherActor,
    db: DrizzleDb = this.db,
  ) {
    return this.eachCampaignVoucher(
      organizationId,
      campaignId,
      db,
      null,
      this.archiveEach(actor, 'Campaign vouchers archived'),
    );
  }

  /**
   * Adds existing vouchers to a campaign, moving any from another, or takes them out of it. All or
   * nothing: a voucher that is not this organization's is a 404, and one that can't change (adding an
   * EXPIRED or ARCHIVED one, or taking out one not in this campaign) refuses the call, naming it.
   * Adding locks the campaign FOR SHARE and refuses a closed one, like creating a voucher in it; the
   * vouchers are locked FOR UPDATE, so a bulk action on either campaign sees them before or after.
   * A closed campaign (`campaignClosed`) keeps its vouchers: taking one out, or moving one to another
   * campaign, would let it go live again, which its closed campaign forbids. The campaigns they leave
   * are locked FOR SHARE too, so none closes unseen.
   * Each voucher that changes gets a `voucher.campaign_changed` audit row. Nothing else about a voucher
   * changes: its dates, points and status are its own.
   */
  async setCampaignVouchers(
    organizationId: string,
    campaignId: string,
    voucherIds: string[],
    mode: 'add' | 'remove',
    db: DrizzleDb = this.db,
  ): Promise<number> {
    return withTenant(db, organizationId, async (tx) => {
      if (mode === 'add') await this.lockCampaignForVouchers(tx, organizationId, campaignId);
      else {
        const [campaign] = await tx
          .select({ status: campaigns.status, endsAt: campaigns.endsAt })
          .from(campaigns)
          .where(and(eq(campaigns.organizationId, organizationId), eq(campaigns.id, campaignId)))
          .for('share');
        if (!campaign) throw notFound('Campaign not found');
        if (campaignClosed(campaign)) throw conflict('A closed campaign keeps its vouchers');
      }
      const rows = await tx
        .select({ id: vouchers.id, code: vouchers.code, status: vouchers.status, campaignId: vouchers.campaignId })
        .from(vouchers)
        .where(and(eq(vouchers.organizationId, organizationId), inArray(vouchers.id, voucherIds)))
        .orderBy(asc(vouchers.code))
        .for('update');
      if (rows.length !== new Set(voucherIds).size) throw notFound('Voucher not found');
      const refused =
        mode === 'add'
          ? rows.filter((row) => row.status === 'EXPIRED' || row.status === 'ARCHIVED')
          : rows.filter((row) => row.campaignId !== campaignId);
      if (refused.length > 0)
        throw conflict(
          mode === 'add'
            ? `An expired or archived voucher can't join a campaign: ${refused.map((row) => row.code).join(', ')}`
            : `Not in this campaign: ${refused.map((row) => row.code).join(', ')}`,
        );
      const to = mode === 'add' ? campaignId : null;
      const changing = rows.filter((row) => row.campaignId !== to);
      if (changing.length === 0) return 0;
      const leaving = [...new Set(changing.flatMap((row) => (row.campaignId ? [row.campaignId] : [])))];
      if (mode === 'add' && leaving.length > 0) {
        const closed = (
          await tx
            .select({ id: campaigns.id, status: campaigns.status, endsAt: campaigns.endsAt })
            .from(campaigns)
            .where(and(eq(campaigns.organizationId, organizationId), inArray(campaigns.id, leaving)))
            .for('share')
        ).filter(campaignClosed);
        const stuck = changing.filter((row) => closed.some((campaign) => campaign.id === row.campaignId));
        if (stuck.length > 0)
          throw conflict(
            `A closed campaign keeps its vouchers, so these can't move: ${stuck.map((row) => row.code).join(', ')}`,
          );
      }
      await tx
        .update(vouchers)
        .set({ campaignId: to, updatedAt: new Date() })
        .where(
          and(
            eq(vouchers.organizationId, organizationId),
            inArray(
              vouchers.id,
              changing.map((row) => row.id),
            ),
          ),
        );
      for (const row of changing)
        await recordAudit(tx, {
          organizationId,
          action: 'voucher.campaign_changed',
          targetType: 'voucher',
          targetId: row.id,
          changes: { campaignId: { from: row.campaignId, to } },
        });
      return changing.length;
    });
  }

  /** The campaign's vouchers (OCT-340), in `code` order. */
  async listCampaignVouchers(organizationId: string, campaignId: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, (tx) =>
      tx
        .select()
        .from(vouchers)
        .where(and(eq(vouchers.organizationId, organizationId), eq(vouchers.campaignId, campaignId)))
        .orderBy(asc(vouchers.code)),
    );
  }

  /**
   * Locks the campaign (OCT-340) a voucher is about to join, FOR SHARE, so it cannot be ended or
   * archived until the voucher is written. Another organization's is not found; an ENDED or ARCHIVED
   * one takes no new vouchers.
   */
  private async lockCampaignForVouchers(tx: DrizzleDb, organizationId: string, campaignId: string) {
    const [campaign] = await tx
      .select({ status: campaigns.status, endsAt: campaigns.endsAt })
      .from(campaigns)
      .where(and(eq(campaigns.organizationId, organizationId), eq(campaigns.id, campaignId)))
      .for('share');
    if (!campaign) throw notFound('Campaign not found');
    if (campaign.status === 'ENDED' || campaign.status === 'ARCHIVED')
      throw conflict(`An ${campaign.status} campaign takes no new vouchers`);
    // Over but not closed yet by the sweep or a read (OCT-343): it is ended all the same.
    if (campaign.endsAt < new Date())
      throw conflict(`This campaign ended at ${campaign.endsAt.toISOString()} and takes no new vouchers`);
  }

  /**
   * A campaign's voucher goes live only while the campaign is open: activating, submitting or
   * approving one whose campaign is ENDED or ARCHIVED, or whose window is over, is a 409, as
   * `activateCampaignVouchers` refuses the whole campaign. The campaign row is locked FOR SHARE, so it
   * cannot close until the voucher is queued. A published voucher keeps its own dates: resuming one is
   * not refused here.
   */
  private async refuseClosedCampaign(tx: DrizzleDb, organizationId: string, voucher: Voucher) {
    if (!voucher.campaignId) return;
    const [campaign] = await tx
      .select({ status: campaigns.status, endsAt: campaigns.endsAt })
      .from(campaigns)
      .where(and(eq(campaigns.organizationId, organizationId), eq(campaigns.id, voucher.campaignId)))
      .for('share');
    if (campaign && campaignClosed(campaign))
      throw conflict("This voucher's campaign is closed, so the voucher can no longer be activated");
  }

  private async lockBatch(tx: DrizzleDb, organizationId: string, batchId: string): Promise<VoucherBatch> {
    const [batch] = await tx
      .select()
      .from(voucherImportBatches)
      .where(and(eq(voucherImportBatches.id, batchId), eq(voucherImportBatches.organizationId, organizationId)))
      .for('update');
    if (!batch) throw notFound('Voucher batch not found');
    return batch;
  }

  /** Newest first; archived batches only when asked for. */
  async listVoucherBatches(organizationId: string, includeArchived: boolean, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, (tx) =>
      tx
        .select()
        .from(voucherImportBatches)
        .where(
          and(
            eq(voucherImportBatches.organizationId, organizationId),
            includeArchived ? undefined : isNull(voucherImportBatches.archivedAt),
          ),
        )
        .orderBy(desc(voucherImportBatches.createdAt)),
    );
  }

  /** Another organization's batch is not found. Its vouchers in `code` order. */
  async findVoucherBatch(organizationId: string, batchId: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, async (tx) => {
      const [batch] = await tx
        .select()
        .from(voucherImportBatches)
        .where(and(eq(voucherImportBatches.id, batchId), eq(voucherImportBatches.organizationId, organizationId)));
      if (!batch) return null;
      const members = await tx
        .select()
        .from(vouchers)
        .where(and(eq(vouchers.organizationId, organizationId), eq(vouchers.importBatchId, batchId)))
        .orderBy(asc(vouchers.code));
      return { batch, vouchers: members };
    });
  }

  /** How many vouchers of each batch are in each status, by batch id. */
  async voucherBatchStatusCounts(
    organizationId: string,
    batchIds: string[],
    db: DrizzleDb = this.db,
  ): Promise<Map<string, Partial<Record<Voucher['status'], number>>>> {
    const counts = new Map<string, Partial<Record<Voucher['status'], number>>>();
    if (!batchIds.length) return counts;
    const rows = await withTenant(db, organizationId, (tx) =>
      tx
        .select({ batchId: vouchers.importBatchId, status: vouchers.status, total: count() })
        .from(vouchers)
        .where(and(eq(vouchers.organizationId, organizationId), inArray(vouchers.importBatchId, batchIds)))
        .groupBy(vouchers.importBatchId, vouchers.status),
    );
    for (const row of rows) {
      if (!row.batchId) continue;
      const entry = counts.get(row.batchId) ?? {};
      entry[row.status] = Number(row.total);
      counts.set(row.batchId, entry);
    }
    return counts;
  }
}
