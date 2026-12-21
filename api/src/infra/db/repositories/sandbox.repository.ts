import { Inject, Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, gte, inArray, lt, ne, sql, type SQL } from 'drizzle-orm';
import { DEFAULT_VOUCHER_REFUND_POLICY, VOUCHER_MIN_USE_WINDOW_MS, voucherUseDeadline } from '@octap/contracts';
import { evaluateVoucherRefund } from '#domain/rewards/refund-policy.js';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import {
  sandboxCreditBalances,
  sandboxLoyaltyTransactions,
  sandboxVoucherOwnerships,
} from '../schema/sandbox.schema.js';
import { vouchers } from '../schema/rewards.schema.js';
import { withTenant } from '../rls.js';
import { withActiveMember } from './member-eligibility.js';
import { hashPayload, OperationPayloadConflictError } from './operations.repository.js';
import { recordAudit } from './audit.repository.js';
import { orderEarnTaken, requireOrderFree, type VoucherRefundContext } from './credits.repository.js';

export type SandboxTransaction = typeof sandboxLoyaltyTransactions.$inferSelect;
export type SandboxBalance = Pick<
  typeof sandboxCreditBalances.$inferSelect,
  'confirmedBalance' | 'pendingRedemption' | 'lifetimeEarned' | 'lifetimeRedeemed'
>;

/** An unsigned sandbox hold is released after this long, like a live one (`pos-redemption.service.ts`). */
export const SANDBOX_HOLD_TTL_MS = 30 * 60 * 1000;

const ZERO: SandboxBalance = { confirmedBalance: 0, pendingRedemption: 0, lifetimeEarned: 0, lifetimeRedeemed: 0 };

/** The member's sandbox balance cannot cover the redemption: `available` is what it can. */
export class SandboxInsufficientPointsError extends Error {
  constructor(readonly available: number) {
    super(`Insufficient sandbox points: ${available} available`);
  }
}

/** Finalize refused: the hold was released or has already failed. */
export class SandboxHoldReleasedError extends Error {}

/** A sandbox voucher or reversal refused: `kind` is the HTTP answer it maps to. */
export class SandboxVoucherError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'INVALID' | 'CONFLICT',
    message: string,
  ) {
    super(message);
  }
}

export type SandboxVoucherCopy = typeof sandboxVoucherOwnerships.$inferSelect;
/** A copy of a prepared or finished sandbox use, with its voucher. */
export interface SandboxVoucherUseItem {
  copy: SandboxVoucherCopy;
  voucher: typeof vouchers.$inferSelect;
}

/** A synthetic id in the `digest` slot: never a Sui digest, never resolvable on-chain. */
export function sandboxDigest(): string {
  return `sandbox_${randomUUID().replaceAll('-', '')}`;
}

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

/**
 * The sandbox ledger (OCT-297). Every write runs under `withActiveMember` (organization and member
 * eligibility, then the tenant's RLS context), the same gate as a live earn or reserve; every read
 * under `withTenant`. It touches only the two sandbox tables: nothing here can reach a real
 * balance, the outbox, a durable command or the chain.
 */
@Injectable()
export class SandboxRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** A CONFIRMED earn, credited at once. A replay of the same key and payload returns the first one. */
  async earn(params: {
    organizationId: string;
    organizationEndUserId: string;
    credentialId: string;
    purchaseAmount: number;
    points: number;
    idempotencyKey: string;
    receiptReference?: string;
    metadata?: Record<string, unknown>;
    /** The campaign the request named (OCT-340); part of the replay check. */
    campaignId?: string;
    /**
     * The campaign applied on its own (`autoApply`) when the request named none: recorded, as live,
     * but not in the replay check, so a retry that names none still matches.
     */
    autoCampaignId?: string;
  }): Promise<{ transaction: SandboxTransaction; balance: SandboxBalance }> {
    const payloadHash = hashPayload({
      type: 'EARN',
      organizationEndUserId: params.organizationEndUserId,
      purchaseAmount: params.purchaseAmount,
      receiptReference: params.receiptReference ?? null,
      metadata: params.metadata ?? null,
      ...(params.campaignId !== undefined ? { campaignId: params.campaignId } : {}),
    });
    return withActiveMember(this.db, params.organizationId, params.organizationEndUserId, async (tx) => {
      // A replay first: its order number is its own. Then one earn per order number, as live.
      const prior = await this.byKey(tx, params.organizationId, params.idempotencyKey, false);
      if (prior) {
        if (prior.payloadHash !== payloadHash) throw new OperationPayloadConflictError(params.idempotencyKey);
        return { transaction: prior, balance: await this.readBalance(tx, params.organizationEndUserId) };
      }
      await requireOrderFree(tx, sandboxLoyaltyTransactions, params.organizationId, params.receiptReference);
      const [inserted] = await tx
        .insert(sandboxLoyaltyTransactions)
        .values({
          organizationId: params.organizationId,
          organizationCustomerId: params.organizationEndUserId,
          credentialId: params.credentialId,
          transactionType: 'EARN',
          status: 'CONFIRMED',
          pointsAmount: params.points,
          purchaseAmount: params.purchaseAmount,
          idempotencyKey: params.idempotencyKey,
          payloadHash,
          receiptReference: params.receiptReference,
          metadata: params.metadata ?? {},
          campaignId: params.campaignId ?? params.autoCampaignId ?? null,
          campaignAutoApplied: params.campaignId === undefined && params.autoCampaignId !== undefined,
          digest: sandboxDigest(),
        })
        // Only the same key racing: another earn racing for the order number is refused below.
        .onConflictDoNothing({
          target: [sandboxLoyaltyTransactions.organizationId, sandboxLoyaltyTransactions.idempotencyKey],
        })
        .returning();
      if (!inserted) {
        const existing = await this.byKey(tx, params.organizationId, params.idempotencyKey);
        if (existing.payloadHash !== payloadHash) throw new OperationPayloadConflictError(params.idempotencyKey);
        return { transaction: existing, balance: await this.readBalance(tx, params.organizationEndUserId) };
      }
      const [balance] = await tx
        .insert(sandboxCreditBalances)
        .values({
          organizationCustomerId: params.organizationEndUserId,
          organizationId: params.organizationId,
          confirmedBalance: params.points,
          lifetimeEarned: params.points,
        })
        .onConflictDoUpdate({
          target: sandboxCreditBalances.organizationCustomerId,
          set: {
            confirmedBalance: sql`${sandboxCreditBalances.confirmedBalance} + ${params.points}`,
            lifetimeEarned: sql`${sandboxCreditBalances.lifetimeEarned} + ${params.points}`,
            updatedAt: new Date(),
          },
        })
        .returning();
      return { transaction: inserted, balance };
    }).catch((error: unknown) =>
      orderEarnTaken(error, this.db, sandboxLoyaltyTransactions, params.organizationId, params.receiptReference),
    );
  }

  /**
   * Holds `points` of the sandbox balance under a PENDING redemption. A replay of the same key and
   * payload returns the same hold (or its outcome). Releases the member's abandoned holds first,
   * before the replay too, so a retry after the hold expired answers FAILED, never a dead PENDING.
   */
  async reserve(params: {
    organizationId: string;
    organizationEndUserId: string;
    credentialId: string;
    points: number;
    idempotencyKey: string;
    orderReference: string;
    benefit: Record<string, unknown>;
  }): Promise<SandboxTransaction> {
    const payloadHash = hashPayload({
      type: 'REDEEM',
      organizationEndUserId: params.organizationEndUserId,
      pointsAmount: params.points,
      ...params.benefit,
    });
    return withActiveMember(this.db, params.organizationId, params.organizationEndUserId, async (tx) => {
      await this.releaseAbandoned(tx, params.organizationEndUserId);
      const existing = await this.byKey(tx, params.organizationId, params.idempotencyKey, false);
      if (existing) {
        if (existing.payloadHash !== payloadHash) throw new OperationPayloadConflictError(params.idempotencyKey);
        return existing;
      }
      const balance = await this.lockBalance(tx, params.organizationId, params.organizationEndUserId);
      const available = balance.confirmedBalance - balance.pendingRedemption;
      if (available < params.points) throw new SandboxInsufficientPointsError(available);
      const [hold] = await tx
        .insert(sandboxLoyaltyTransactions)
        .values({
          organizationId: params.organizationId,
          organizationCustomerId: params.organizationEndUserId,
          credentialId: params.credentialId,
          transactionType: 'REDEEM',
          status: 'PENDING',
          pointsAmount: params.points,
          idempotencyKey: params.idempotencyKey,
          payloadHash,
          receiptReference: params.orderReference,
          metadata: { benefit: params.benefit },
          digest: sandboxDigest(),
        })
        .onConflictDoNothing()
        .returning();
      // A concurrent reserve under the same key won the insert: answer with its hold.
      if (!hold) return this.reserveReplay(tx, params.organizationId, params.idempotencyKey, payloadHash);
      await tx
        .update(sandboxCreditBalances)
        .set({
          pendingRedemption: sql`${sandboxCreditBalances.pendingRedemption} + ${params.points}`,
          updatedAt: new Date(),
        })
        .where(eq(sandboxCreditBalances.organizationCustomerId, params.organizationEndUserId));
      return hold;
    });
  }

  /**
   * Settles a sandbox hold by its digest, as the customer's device would with a signature. The
   * digest is the only thing that identifies it (finalize carries no key), so the lookup is the
   * one RLS exception here; everything after it runs under the hold's organization. Returns
   * `undefined` for an unknown digest. An expired hold is released in a transaction that commits,
   * and only then refused.
   */
  async finalize(
    digest: string,
    now = new Date(),
  ): Promise<{ transaction: SandboxTransaction; balance: SandboxBalance } | undefined> {
    const [found] = await this.db
      .select({ organizationId: sandboxLoyaltyTransactions.organizationId })
      .from(sandboxLoyaltyTransactions)
      .where(
        and(eq(sandboxLoyaltyTransactions.digest, digest), eq(sandboxLoyaltyTransactions.transactionType, 'REDEEM')),
      );
    if (!found) return undefined;
    const outcome = await withTenant(this.db, found.organizationId, async (tx) => {
      const [hold] = await tx
        .select()
        .from(sandboxLoyaltyTransactions)
        .where(eq(sandboxLoyaltyTransactions.digest, digest))
        .for('update');
      if (hold.status === 'CONFIRMED') {
        return { transaction: hold, balance: await this.readBalance(tx, hold.organizationCustomerId) };
      }
      if (hold.status !== 'PENDING')
        throw new SandboxHoldReleasedError('This reserved redemption was released; reserve again');
      await this.lockBalance(tx, hold.organizationId, hold.organizationCustomerId);
      if (now.getTime() - hold.createdAt.getTime() > SANDBOX_HOLD_TTL_MS) {
        await this.settleHold(tx, hold, 'FAILED');
        return 'EXPIRED' as const;
      }
      const [confirmed] = await this.settleHold(tx, hold, 'CONFIRMED');
      return { transaction: confirmed, balance: await this.readBalance(tx, hold.organizationCustomerId) };
    });
    // Refused outside the transaction: a throw inside it would roll the release back.
    if (outcome === 'EXPIRED')
      throw new SandboxHoldReleasedError('This reserved redemption expired unsigned and was released; reserve again');
    return outcome;
  }

  /** The member's sandbox balance, zero before their first sandbox earn. Releases abandoned holds first. */
  async balance(organizationId: string, organizationEndUserId: string): Promise<SandboxBalance> {
    return withTenant(this.db, organizationId, async (tx) => {
      await this.releaseAbandoned(tx, organizationEndUserId);
      return this.readBalance(tx, organizationEndUserId);
    });
  }

  /**
   * Newest first; `null` when `cursor` is not one of this member's sandbox transactions. Releases
   * abandoned holds first, as `balance` does, so history and balance agree. `range` keeps the rows
   * created from `range.from` (included) to `range.to` (excluded).
   */
  async listByMember(
    organizationId: string,
    organizationEndUserId: string,
    limit: number,
    cursor?: string,
    range: { from?: Date; to?: Date } = {},
  ) {
    return withTenant(this.db, organizationId, async (tx) => {
      await this.releaseAbandoned(tx, organizationEndUserId);
      const ofMember = and(
        eq(sandboxLoyaltyTransactions.organizationId, organizationId),
        eq(sandboxLoyaltyTransactions.organizationCustomerId, organizationEndUserId),
      );
      if (cursor) {
        const [anchor] = await tx
          .select({ id: sandboxLoyaltyTransactions.id })
          .from(sandboxLoyaltyTransactions)
          .where(and(ofMember, eq(sandboxLoyaltyTransactions.id, cursor)));
        if (!anchor) return null;
      }
      const rows = await tx
        .select()
        .from(sandboxLoyaltyTransactions)
        .where(
          and(
            ofMember,
            range.from ? gte(sandboxLoyaltyTransactions.createdAt, range.from) : undefined,
            range.to ? lt(sandboxLoyaltyTransactions.createdAt, range.to) : undefined,
            cursor
              ? sql`(${sandboxLoyaltyTransactions.createdAt}, ${sandboxLoyaltyTransactions.id}) < (select a.created_at, a.id from ${sandboxLoyaltyTransactions} a where a.id = ${cursor})`
              : undefined,
          ),
        )
        .orderBy(desc(sandboxLoyaltyTransactions.createdAt), desc(sandboxLoyaltyTransactions.id))
        .limit(limit + 1);
      const more = rows.length > limit;
      if (more) rows.pop();
      return { rows, nextCursor: more ? rows.at(-1)!.id : null };
    });
  }

  /**
   * The organization's sandbox history across members, newest first, for the console's Sandbox view
   * of Transactions; narrowed by type, status, member and window like the live list. `null` when
   * `cursor` is not one of the organization's sandbox transactions. Releases the organization's
   * abandoned holds first, so a hold no one will finish does not read as pending.
   */
  async listByOrganization(
    organizationId: string,
    filters: {
      type?: SandboxTransaction['transactionType'];
      status?: SandboxTransaction['status'];
      memberId?: string;
      /** The campaign whose boost applied, named or applied on its own. */
      campaignId?: string;
      /** The sandbox key the row was made under. */
      credentialId?: string;
      receiptReference?: string;
      from?: Date;
      to?: Date;
    },
    limit: number,
    cursor?: string,
  ) {
    return withTenant(this.db, organizationId, async (tx) => {
      await this.releaseAbandoned(tx, eq(sandboxLoyaltyTransactions.organizationId, organizationId));
      const ofOrganization = eq(sandboxLoyaltyTransactions.organizationId, organizationId);
      if (cursor) {
        const [anchor] = await tx
          .select({ id: sandboxLoyaltyTransactions.id })
          .from(sandboxLoyaltyTransactions)
          .where(and(ofOrganization, eq(sandboxLoyaltyTransactions.id, cursor)));
        if (!anchor) return null;
      }
      const rows = await tx
        .select()
        .from(sandboxLoyaltyTransactions)
        .where(
          and(
            ofOrganization,
            filters.type ? eq(sandboxLoyaltyTransactions.transactionType, filters.type) : undefined,
            filters.status ? eq(sandboxLoyaltyTransactions.status, filters.status) : undefined,
            filters.memberId ? eq(sandboxLoyaltyTransactions.organizationCustomerId, filters.memberId) : undefined,
            filters.campaignId ? eq(sandboxLoyaltyTransactions.campaignId, filters.campaignId) : undefined,
            filters.credentialId ? eq(sandboxLoyaltyTransactions.credentialId, filters.credentialId) : undefined,
            filters.receiptReference
              ? eq(sandboxLoyaltyTransactions.receiptReference, filters.receiptReference)
              : undefined,
            filters.from ? gte(sandboxLoyaltyTransactions.createdAt, filters.from) : undefined,
            filters.to ? lt(sandboxLoyaltyTransactions.createdAt, filters.to) : undefined,
            cursor
              ? sql`(${sandboxLoyaltyTransactions.createdAt}, ${sandboxLoyaltyTransactions.id}) < (select a.created_at, a.id from ${sandboxLoyaltyTransactions} a where a.id = ${cursor})`
              : undefined,
          ),
        )
        .orderBy(desc(sandboxLoyaltyTransactions.createdAt), desc(sandboxLoyaltyTransactions.id))
        .limit(limit + 1);
      const more = rows.length > limit;
      if (more) rows.pop();
      return { rows, nextCursor: more ? rows.at(-1)!.id : null };
    });
  }

  /**
   * A member claims one of the organization's vouchers with a sandbox key (role gaps): the live
   * voucher's checks (active, started, not ending too soon, not sold out, the per-member limit counted
   * over sandbox copies), against nothing live. A paid claim holds its points behind a PENDING sandbox
   * REDEEM under the claim's key, which the customer's device finalizes like a redemption; a free one
   * is AVAILABLE at once. A replay of the key returns the same copy; another voucher or member under
   * it is a conflict.
   */
  async claimVoucher(params: {
    organizationId: string;
    organizationEndUserId: string;
    credentialId: string;
    voucherId: string;
    idempotencyKey: string;
  }): Promise<{ copy: SandboxVoucherCopy; hold: SandboxTransaction | null }> {
    return withActiveMember(this.db, params.organizationId, params.organizationEndUserId, async (tx) => {
      await this.releaseAbandoned(tx, params.organizationEndUserId);
      const balance = await this.lockBalance(tx, params.organizationId, params.organizationEndUserId);
      const [prior] = await tx
        .select()
        .from(sandboxVoucherOwnerships)
        .where(
          and(
            eq(sandboxVoucherOwnerships.organizationId, params.organizationId),
            eq(sandboxVoucherOwnerships.idempotencyKey, params.idempotencyKey),
          ),
        );
      if (prior) {
        if (prior.voucherId !== params.voucherId || prior.organizationCustomerId !== params.organizationEndUserId)
          throw new OperationPayloadConflictError(params.idempotencyKey);
        return { copy: prior, hold: await this.holdOf(tx, prior) };
      }
      if (await this.byKey(tx, params.organizationId, params.idempotencyKey, false))
        throw new OperationPayloadConflictError(params.idempotencyKey);
      const [voucher] = await tx
        .select()
        .from(vouchers)
        .where(and(eq(vouchers.id, params.voucherId), eq(vouchers.organizationId, params.organizationId)));
      if (!voucher) throw new SandboxVoucherError('NOT_FOUND', 'Voucher not found');
      const now = new Date();
      if (voucher.status !== 'ACTIVE')
        throw new SandboxVoucherError('INVALID', `Voucher is not active (current status: ${voucher.status})`);
      if (voucher.startsAt && voucher.startsAt > now)
        throw new SandboxVoucherError('INVALID', 'Voucher has not started');
      if (voucher.expiresAt !== null && voucher.expiresAt.getTime() < now.getTime() + VOUCHER_MIN_USE_WINDOW_MS)
        throw new SandboxVoucherError('INVALID', 'Voucher expires too soon to be issued');
      // Read from the live voucher, never taken from it: the sandbox has no stock of its own.
      if (voucher.totalSupply !== null && voucher.claimedCount >= voucher.totalSupply)
        throw new SandboxVoucherError('INVALID', 'Voucher is completely depleted');
      if (voucher.perMemberLimit !== null) {
        // Under the member's sandbox balance lock taken above, so two claims count one after the other.
        const [{ held }] = await tx
          .select({ held: count() })
          .from(sandboxVoucherOwnerships)
          .where(
            and(
              eq(sandboxVoucherOwnerships.voucherId, voucher.id),
              eq(sandboxVoucherOwnerships.organizationCustomerId, params.organizationEndUserId),
              ne(sandboxVoucherOwnerships.status, 'CANCELLED'),
            ),
          );
        if (held >= voucher.perMemberLimit)
          throw new SandboxVoucherError(
            'CONFLICT',
            `Member has reached this voucher's per-member limit (${voucher.perMemberLimit}); cancelled vouchers don't count`,
          );
      }
      const pointsCost = Number(voucher.pointsCost);
      let hold: SandboxTransaction | null = null;
      const copyId = randomUUID();
      if (pointsCost > 0) {
        const available = balance.confirmedBalance - balance.pendingRedemption;
        if (available < pointsCost) throw new SandboxInsufficientPointsError(available);
        [hold] = await tx
          .insert(sandboxLoyaltyTransactions)
          .values({
            organizationId: params.organizationId,
            organizationCustomerId: params.organizationEndUserId,
            credentialId: params.credentialId,
            transactionType: 'REDEEM',
            status: 'PENDING',
            pointsAmount: pointsCost,
            idempotencyKey: params.idempotencyKey,
            payloadHash: hashPayload({
              type: 'VOUCHER_CLAIM',
              voucherId: voucher.id,
              memberId: params.organizationEndUserId,
            }),
            metadata: { voucherClaim: { voucherId: voucher.id, voucherOwnershipId: copyId } },
            digest: sandboxDigest(),
          })
          .returning();
        await tx
          .update(sandboxCreditBalances)
          .set({ pendingRedemption: sql`${sandboxCreditBalances.pendingRedemption} + ${pointsCost}`, updatedAt: now })
          .where(eq(sandboxCreditBalances.organizationCustomerId, params.organizationEndUserId));
      }
      const [copy] = await tx
        .insert(sandboxVoucherOwnerships)
        .values({
          id: copyId,
          organizationId: params.organizationId,
          organizationCustomerId: params.organizationEndUserId,
          voucherId: voucher.id,
          credentialId: params.credentialId,
          idempotencyKey: params.idempotencyKey,
          serialCode: `SANDBOX-${voucher.code.toUpperCase()}-${randomBytes(6).toString('hex').toUpperCase()}`,
          status: hold ? 'RESERVED' : 'AVAILABLE',
          pointsCost,
          claimTransactionId: hold?.id ?? null,
          refundPolicySnapshot: voucher.refundPolicySnapshot ?? { ...DEFAULT_VOUCHER_REFUND_POLICY },
          expiresAt: voucherUseDeadline(voucher, now),
        })
        .returning();
      return { copy, hold };
    });
  }

  /** One sandbox copy of the organization's, by id, with its hold; undefined when it is not one. */
  async findVoucherCopy(
    organizationId: string,
    copyId: string,
  ): Promise<{ copy: SandboxVoucherCopy; hold: SandboxTransaction | null } | undefined> {
    return withTenant(this.db, organizationId, async (tx) => {
      const [found] = await tx
        .select({ member: sandboxVoucherOwnerships.organizationCustomerId })
        .from(sandboxVoucherOwnerships)
        .where(
          and(eq(sandboxVoucherOwnerships.organizationId, organizationId), eq(sandboxVoucherOwnerships.id, copyId)),
        );
      if (!found) return undefined;
      await this.releaseAbandoned(tx, found.member);
      const [copy] = await tx.select().from(sandboxVoucherOwnerships).where(eq(sandboxVoucherOwnerships.id, copyId));
      return { copy, hold: await this.holdOf(tx, copy) };
    });
  }

  /** A member's sandbox copies with their voucher, newest first. */
  async memberVoucherCopies(organizationId: string, organizationEndUserId: string) {
    return withTenant(this.db, organizationId, async (tx) => {
      await this.releaseAbandoned(tx, organizationEndUserId);
      return tx
        .select({ copy: sandboxVoucherOwnerships, voucher: vouchers })
        .from(sandboxVoucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, sandboxVoucherOwnerships.voucherId))
        .where(
          and(
            eq(sandboxVoucherOwnerships.organizationId, organizationId),
            eq(sandboxVoucherOwnerships.organizationCustomerId, organizationEndUserId),
          ),
        )
        .orderBy(desc(sandboxVoucherOwnerships.claimedAt), desc(sandboxVoucherOwnerships.id));
    });
  }

  /**
   * Prepares a use of 1–5 of one member's sandbox copies (role gaps), for any signature to finalize:
   * each AVAILABLE and before its deadline, none prepared under another key. A replay of the key
   * returns the same use; another set of serials or order under it is a conflict. A use left
   * unsigned for `SANDBOX_HOLD_TTL_MS` is dropped, and its copies can be used again.
   */
  async prepareVoucherUse(params: {
    organizationId: string;
    serialCodes: string[];
    idempotencyKey: string;
    orderReference?: string;
  }): Promise<{ items: SandboxVoucherUseItem[]; digest: string | null }> {
    return withTenant(this.db, params.organizationId, async (tx) => {
      await this.dropAbandonedUses(tx, params.organizationId);
      const prior = await tx
        .select({ copy: sandboxVoucherOwnerships, voucher: vouchers })
        .from(sandboxVoucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, sandboxVoucherOwnerships.voucherId))
        .where(
          and(
            eq(sandboxVoucherOwnerships.organizationId, params.organizationId),
            eq(sandboxVoucherOwnerships.useIdempotencyKey, params.idempotencyKey),
          ),
        );
      if (prior.length) {
        const same =
          prior.length === params.serialCodes.length &&
          params.serialCodes.every((serial) => prior.some((row) => row.copy.serialCode === serial)) &&
          (prior[0].copy.useOrderReference ?? undefined) === params.orderReference;
        if (!same) throw new OperationPayloadConflictError(params.idempotencyKey);
        const ordered = params.serialCodes.map((serial) => prior.find((row) => row.copy.serialCode === serial)!);
        return { items: ordered, digest: ordered[0].copy.status === 'REDEEMED' ? null : ordered[0].copy.useDigest };
      }
      const rows = await tx
        .select({ copy: sandboxVoucherOwnerships, voucher: vouchers })
        .from(sandboxVoucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, sandboxVoucherOwnerships.voucherId))
        .where(
          and(
            eq(sandboxVoucherOwnerships.organizationId, params.organizationId),
            inArray(sandboxVoucherOwnerships.serialCode, params.serialCodes),
          ),
        )
        .orderBy(asc(sandboxVoucherOwnerships.id))
        .for('update', { of: sandboxVoucherOwnerships });
      const now = new Date();
      const items = params.serialCodes.map((serial) => {
        const row = rows.find((candidate) => candidate.copy.serialCode === serial);
        if (!row) throw new SandboxVoucherError('NOT_FOUND', `Sandbox voucher ${serial} not found`);
        if (row.copy.status !== 'AVAILABLE' || (row.copy.expiresAt && row.copy.expiresAt <= now))
          throw new SandboxVoucherError(
            'INVALID',
            `Sandbox voucher ${serial} cannot be used (current status: ${row.copy.expiresAt && row.copy.expiresAt <= now ? 'EXPIRED' : row.copy.status})`,
          );
        return row;
      });
      // As live: an unsigned use can't land, so a new one replaces it and frees every copy it held.
      const replaced = [
        ...new Set(items.map((row) => row.copy.useDigest).filter((digest): digest is string => !!digest)),
      ];
      if (replaced.length)
        await tx
          .update(sandboxVoucherOwnerships)
          .set({
            useDigest: null,
            useIdempotencyKey: null,
            useOrderReference: null,
            usePreparedAt: null,
            updatedAt: now,
          })
          .where(inArray(sandboxVoucherOwnerships.useDigest, replaced));
      if (new Set(items.map((row) => row.copy.organizationCustomerId)).size > 1)
        throw new SandboxVoucherError('INVALID', 'All vouchers of one use must belong to one member');
      const digest = sandboxDigest();
      const updated = await tx
        .update(sandboxVoucherOwnerships)
        .set({
          useDigest: digest,
          useIdempotencyKey: params.idempotencyKey,
          useOrderReference: params.orderReference ?? null,
          usePreparedAt: now,
          updatedAt: now,
        })
        .where(
          inArray(
            sandboxVoucherOwnerships.id,
            items.map((row) => row.copy.id),
          ),
        )
        .returning();
      return {
        items: items.map((row) => ({ ...row, copy: updated.find((copy) => copy.id === row.copy.id)! })),
        digest,
      };
    });
  }

  /**
   * Marks a prepared sandbox use REDEEMED, as the customer's device would with a signature; the digest
   * is the only thing that identifies it, so the lookup is the RLS exception, as in `finalize`.
   * Undefined for an unknown digest. A use left unsigned too long is dropped in a transaction that
   * commits, and only then refused.
   */
  async finalizeVoucherUse(digest: string, now = new Date()): Promise<SandboxVoucherUseItem[] | undefined> {
    const [found] = await this.db
      .select({ organizationId: sandboxVoucherOwnerships.organizationId })
      .from(sandboxVoucherOwnerships)
      .where(eq(sandboxVoucherOwnerships.useDigest, digest))
      .limit(1);
    if (!found) return undefined;
    const outcome = await withTenant(this.db, found.organizationId, async (tx) => {
      const rows = await tx
        .select({ copy: sandboxVoucherOwnerships, voucher: vouchers })
        .from(sandboxVoucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, sandboxVoucherOwnerships.voucherId))
        .where(eq(sandboxVoucherOwnerships.useDigest, digest))
        .orderBy(asc(sandboxVoucherOwnerships.serialCode))
        .for('update', { of: sandboxVoucherOwnerships });
      if (!rows.length) return 'RELEASED' as const;
      if (rows.every((row) => row.copy.status === 'REDEEMED')) return rows;
      if (now.getTime() - rows[0].copy.usePreparedAt!.getTime() > SANDBOX_HOLD_TTL_MS) {
        await this.dropAbandonedUses(tx, found.organizationId, now);
        return 'EXPIRED' as const;
      }
      const updated = await tx
        .update(sandboxVoucherOwnerships)
        .set({ status: 'REDEEMED', redeemedAt: now, updatedAt: now })
        .where(eq(sandboxVoucherOwnerships.useDigest, digest))
        .returning();
      return rows.map((row) => ({ ...row, copy: updated.find((copy) => copy.id === row.copy.id)! }));
    });
    if (outcome === 'EXPIRED')
      throw new SandboxHoldReleasedError('This voucher use expired unsigned and was released; prepare it again');
    if (outcome === 'RELEASED') throw new SandboxHoldReleasedError('This voucher use was released; prepare it again');
    return outcome;
  }

  /**
   * Reverses a CONFIRMED sandbox earn or redemption once (role gaps), as live: an earn only while the
   * member's sandbox balance, less what is held, covers its points (the sandbox has no buckets); a
   * voucher claim by the copy's refund policy, as live, the copy cancelled when unused. A replay of
   * the key returns the same reversal; the key used for anything else is a conflict.
   */
  async reverse(params: {
    organizationId: string;
    credentialId: string;
    transactionId: string;
    idempotencyKey: string;
    reason: string;
  }): Promise<{ reversal: SandboxTransaction; original: SandboxTransaction; balance: SandboxBalance }> {
    const payloadHash = hashPayload({ type: 'REVERSAL', transactionId: params.transactionId, reason: params.reason });
    return withTenant(this.db, params.organizationId, async (tx) => {
      const replay = async () => {
        const prior = await this.byKey(tx, params.organizationId, params.idempotencyKey, false);
        if (!prior) return undefined;
        if (prior.transactionType !== 'REVERSAL' || prior.payloadHash !== payloadHash)
          throw new OperationPayloadConflictError(params.idempotencyKey);
        const [original] = await tx
          .select()
          .from(sandboxLoyaltyTransactions)
          .where(eq(sandboxLoyaltyTransactions.id, prior.reversesTransactionId!));
        return { reversal: prior, original, balance: await this.readBalance(tx, prior.organizationCustomerId) };
      };
      const early = await replay();
      if (early) return early;
      const [found] = await tx
        .select({ member: sandboxLoyaltyTransactions.organizationCustomerId })
        .from(sandboxLoyaltyTransactions)
        .where(
          and(
            eq(sandboxLoyaltyTransactions.organizationId, params.organizationId),
            eq(sandboxLoyaltyTransactions.id, params.transactionId),
          ),
        );
      if (!found) throw new SandboxVoucherError('NOT_FOUND', `Transaction ${params.transactionId} was not found`);
      // Balance, then the line: only a confirmed line is reversed, and no finalize or hold release
      // locks one of those.
      const balance = await this.lockBalance(tx, params.organizationId, found.member);
      const [original] = await tx
        .select()
        .from(sandboxLoyaltyTransactions)
        .where(eq(sandboxLoyaltyTransactions.id, params.transactionId))
        .for('update');
      // The same reversal, sent twice at once: the second waited on the lock and now replays the first.
      if (original.status === 'REVERSED') {
        const again = await replay();
        if (again) return again;
      }
      if (original.transactionType !== 'EARN' && original.transactionType !== 'REDEEM')
        throw new SandboxVoucherError('INVALID', `Transactions of type ${original.transactionType} cannot be reversed`);
      if (original.status !== 'CONFIRMED')
        throw new SandboxVoucherError(
          'INVALID',
          original.status === 'REVERSED'
            ? 'This transaction has already been reversed'
            : `Only a CONFIRMED transaction can be reversed (current status: ${original.status})`,
        );
      const points = original.pointsAmount;
      if (original.transactionType === 'EARN' && original.pointsAmount === 0)
        throw new SandboxVoucherError('INVALID', 'This purchase earned no points, so there is nothing to reverse');
      if (original.transactionType === 'EARN' && balance.confirmedBalance - balance.pendingRedemption < points)
        throw new SandboxVoucherError('CONFLICT', 'Some of its points were already spent or are held by a redemption');
      const now = new Date();
      let voucherRefund: Record<string, unknown> = {};
      if (original.transactionType === 'REDEEM') {
        const [copy] = await tx
          .select()
          .from(sandboxVoucherOwnerships)
          .where(eq(sandboxVoucherOwnerships.claimTransactionId, original.id))
          .for('update');
        if (copy) {
          // As live: a use the customer may be signing would land after this refund.
          if (copy.useDigest)
            throw new SandboxVoucherError(
              'CONFLICT',
              'This voucher cannot be refunded: a use of it is still in progress',
            );
          const decision = evaluateVoucherRefund(
            {
              status: copy.status,
              claimedAt: copy.claimedAt,
              expiresAt: copy.expiresAt,
              refundPolicySnapshot: copy.refundPolicySnapshot as VoucherRefundContext['refundPolicySnapshot'],
            },
            now.getTime(),
          );
          if (!decision.allowed)
            throw new SandboxVoucherError('CONFLICT', `This voucher cannot be refunded: ${decision.reason}`);
          await tx
            .update(sandboxVoucherOwnerships)
            .set({ status: decision.nextStatus, updatedAt: now })
            .where(eq(sandboxVoucherOwnerships.id, copy.id));
          voucherRefund = {
            voucherRefund: { voucherOwnershipId: copy.id, couponStatus: copy.status, decision: decision.reason },
          };
        }
      }
      await tx
        .update(sandboxLoyaltyTransactions)
        .set({ status: 'REVERSED', updatedAt: now })
        .where(eq(sandboxLoyaltyTransactions.id, original.id));
      const [reversal] = await tx
        .insert(sandboxLoyaltyTransactions)
        .values({
          organizationId: params.organizationId,
          organizationCustomerId: original.organizationCustomerId,
          credentialId: params.credentialId,
          transactionType: 'REVERSAL',
          status: 'CONFIRMED',
          pointsAmount: points,
          idempotencyKey: params.idempotencyKey,
          payloadHash,
          receiptReference: params.reason,
          metadata: { reversedTransactionType: original.transactionType, ...voucherRefund },
          reversesTransactionId: original.id,
          digest: sandboxDigest(),
        })
        .returning();
      const delta = original.transactionType === 'EARN' ? -points : points;
      const [after] = await tx
        .update(sandboxCreditBalances)
        .set({ confirmedBalance: sql`${sandboxCreditBalances.confirmedBalance} + ${delta}`, updatedAt: now })
        .where(eq(sandboxCreditBalances.organizationCustomerId, original.organizationCustomerId))
        .returning();
      return { reversal, original: { ...original, status: 'REVERSED' as const }, balance: after };
    });
  }

  /**
   * The business cancels a sandbox redemption (or paid voucher claim) still waiting for a signature
   * (role gaps): released as an abandoned hold is, its claim's copy CANCELLED. Undefined when it is no
   * sandbox redemption of the organization; a settled one is answered as it stands.
   */
  async cancelHold(organizationId: string, transactionId: string): Promise<SandboxTransaction | undefined> {
    return withTenant(this.db, organizationId, async (tx) => {
      const [found] = await tx
        .select({ member: sandboxLoyaltyTransactions.organizationCustomerId })
        .from(sandboxLoyaltyTransactions)
        .where(
          and(
            eq(sandboxLoyaltyTransactions.organizationId, organizationId),
            eq(sandboxLoyaltyTransactions.id, transactionId),
            eq(sandboxLoyaltyTransactions.transactionType, 'REDEEM'),
          ),
        );
      if (!found) return undefined;
      // The hold first, then the balance: the order a finalize and the 30-minute release lock in.
      const [hold] = await tx
        .select()
        .from(sandboxLoyaltyTransactions)
        .where(eq(sandboxLoyaltyTransactions.id, transactionId))
        .for('update');
      if (hold.status !== 'PENDING') return hold;
      await this.lockBalance(tx, organizationId, found.member);
      const [released] = await this.settleHold(tx, hold, 'FAILED', 'CANCELLED');
      return released;
    });
  }

  /** The business cancels a prepared sandbox voucher use (role gaps): its copies can be used again. */
  async cancelVoucherUse(organizationId: string, idempotencyKey: string): Promise<'CANCELLED' | 'USED' | undefined> {
    return withTenant(this.db, organizationId, async (tx) => {
      const copies = await tx
        .select()
        .from(sandboxVoucherOwnerships)
        .where(
          and(
            eq(sandboxVoucherOwnerships.organizationId, organizationId),
            eq(sandboxVoucherOwnerships.useIdempotencyKey, idempotencyKey),
          ),
        )
        .for('update');
      if (!copies.length) return undefined;
      if (copies.some((copy) => copy.status === 'REDEEMED')) return 'USED';
      await tx
        .update(sandboxVoucherOwnerships)
        .set({
          useDigest: null,
          useIdempotencyKey: null,
          useOrderReference: null,
          usePreparedAt: null,
          updatedAt: new Date(),
        })
        .where(
          inArray(
            sandboxVoucherOwnerships.id,
            copies.map((copy) => copy.id),
          ),
        );
      return 'CANCELLED';
    });
  }

  /** A paid copy's points hold; null for a free one. */
  private async holdOf(tx: Tx, copy: SandboxVoucherCopy): Promise<SandboxTransaction | null> {
    if (!copy.claimTransactionId) return null;
    const [hold] = await tx
      .select()
      .from(sandboxLoyaltyTransactions)
      .where(eq(sandboxLoyaltyTransactions.id, copy.claimTransactionId));
    return hold ?? null;
  }

  /** Drops the organization's sandbox uses left unsigned past `SANDBOX_HOLD_TTL_MS`: their copies stay AVAILABLE. */
  private async dropAbandonedUses(tx: Tx, organizationId: string, now = new Date()): Promise<void> {
    await tx
      .update(sandboxVoucherOwnerships)
      .set({ useDigest: null, useIdempotencyKey: null, useOrderReference: null, usePreparedAt: null, updatedAt: now })
      .where(
        and(
          eq(sandboxVoucherOwnerships.organizationId, organizationId),
          eq(sandboxVoucherOwnerships.status, 'AVAILABLE'),
          lt(sandboxVoucherOwnerships.usePreparedAt, new Date(now.getTime() - SANDBOX_HOLD_TTL_MS)),
        ),
      );
  }

  /**
   * Starts the organization's sandbox over (OCT-433): every sandbox balance and transaction, pending
   * holds included, on the caller's `tx`, with a `sandbox.reset` audit row. Nothing live is touched.
   */
  async reset(
    tx: DrizzleDb,
    organizationId: string,
  ): Promise<{ balancesCleared: number; transactionsCleared: number; vouchersCleared: number }> {
    return withTenant(tx, organizationId, async (scoped) => {
      const copies = await scoped
        .delete(sandboxVoucherOwnerships)
        .where(eq(sandboxVoucherOwnerships.organizationId, organizationId))
        .returning({ id: sandboxVoucherOwnerships.id });
      const transactions = await scoped
        .delete(sandboxLoyaltyTransactions)
        .where(eq(sandboxLoyaltyTransactions.organizationId, organizationId))
        .returning({ id: sandboxLoyaltyTransactions.id });
      const balances = await scoped
        .delete(sandboxCreditBalances)
        .where(eq(sandboxCreditBalances.organizationId, organizationId))
        .returning({ id: sandboxCreditBalances.organizationCustomerId });
      const cleared = {
        balancesCleared: balances.length,
        transactionsCleared: transactions.length,
        vouchersCleared: copies.length,
      };
      await recordAudit(scoped, {
        organizationId,
        action: 'sandbox.reset',
        targetType: 'sandbox',
        targetId: organizationId,
        changes: cleared,
      });
      return cleared;
    });
  }

  async findByKey(organizationId: string, idempotencyKey: string): Promise<SandboxTransaction | undefined> {
    return withTenant(this.db, organizationId, (tx) => this.byKey(tx, organizationId, idempotencyKey, false));
  }

  private async byKey(tx: Tx, organizationId: string, idempotencyKey: string): Promise<SandboxTransaction>;
  private async byKey(
    tx: Tx,
    organizationId: string,
    idempotencyKey: string,
    required: false,
  ): Promise<SandboxTransaction | undefined>;
  private async byKey(tx: Tx, organizationId: string, idempotencyKey: string, required = true) {
    const [row] = await tx
      .select()
      .from(sandboxLoyaltyTransactions)
      .where(
        and(
          eq(sandboxLoyaltyTransactions.organizationId, organizationId),
          eq(sandboxLoyaltyTransactions.idempotencyKey, idempotencyKey),
        ),
      );
    if (!row && required) throw new Error(`Sandbox transaction under key ${idempotencyKey} vanished`);
    return row;
  }

  private async reserveReplay(tx: Tx, organizationId: string, idempotencyKey: string, payloadHash: string) {
    const existing = await this.byKey(tx, organizationId, idempotencyKey);
    if (existing.payloadHash !== payloadHash) throw new OperationPayloadConflictError(idempotencyKey);
    return existing;
  }

  private async readBalance(tx: Tx, organizationEndUserId: string): Promise<SandboxBalance> {
    const [row] = await tx
      .select()
      .from(sandboxCreditBalances)
      .where(eq(sandboxCreditBalances.organizationCustomerId, organizationEndUserId));
    return row ?? ZERO;
  }

  /** The balance row, created at zero if needed, locked until the transaction ends. */
  private async lockBalance(tx: Tx, organizationId: string, organizationEndUserId: string): Promise<SandboxBalance> {
    await tx
      .insert(sandboxCreditBalances)
      .values({ organizationCustomerId: organizationEndUserId, organizationId })
      .onConflictDoNothing();
    const [row] = await tx
      .select()
      .from(sandboxCreditBalances)
      .where(eq(sandboxCreditBalances.organizationCustomerId, organizationEndUserId))
      .for('update');
    return row;
  }

  /** Moves a PENDING hold out of `pendingRedemption`: spent when CONFIRMED, returned when FAILED. */
  private async settleHold(
    tx: Tx,
    hold: SandboxTransaction,
    status: 'CONFIRMED' | 'FAILED',
    failureCode?: 'CANCELLED',
  ) {
    const settled = await tx
      .update(sandboxLoyaltyTransactions)
      .set({ status, ...(failureCode ? { failureCode } : {}), updatedAt: new Date() })
      .where(and(eq(sandboxLoyaltyTransactions.id, hold.id), eq(sandboxLoyaltyTransactions.status, 'PENDING')))
      .returning();
    if (settled.length === 0) return settled;
    // A paid voucher claim's copy follows its hold (role gaps): issued when signed, cancelled when released.
    await tx
      .update(sandboxVoucherOwnerships)
      .set({ status: status === 'CONFIRMED' ? 'AVAILABLE' : 'CANCELLED', updatedAt: new Date() })
      .where(
        and(eq(sandboxVoucherOwnerships.claimTransactionId, hold.id), eq(sandboxVoucherOwnerships.status, 'RESERVED')),
      );
    const spent = status === 'CONFIRMED' ? hold.pointsAmount : 0;
    await tx
      .update(sandboxCreditBalances)
      .set({
        pendingRedemption: sql`${sandboxCreditBalances.pendingRedemption} - ${hold.pointsAmount}`,
        confirmedBalance: sql`${sandboxCreditBalances.confirmedBalance} - ${spent}`,
        lifetimeRedeemed: sql`${sandboxCreditBalances.lifetimeRedeemed} + ${spent}`,
        updatedAt: new Date(),
      })
      .where(eq(sandboxCreditBalances.organizationCustomerId, hold.organizationCustomerId));
    return settled;
  }

  /**
   * Releases the PENDING holds older than `SANDBOX_HOLD_TTL_MS`: one member's (by ID), or those
   * matching `scope`, such as a whole organization's.
   */
  private async releaseAbandoned(tx: Tx, scope: string | SQL): Promise<void> {
    const stale = await tx
      .select()
      .from(sandboxLoyaltyTransactions)
      .where(
        and(
          typeof scope === 'string' ? eq(sandboxLoyaltyTransactions.organizationCustomerId, scope) : scope,
          eq(sandboxLoyaltyTransactions.transactionType, 'REDEEM'),
          eq(sandboxLoyaltyTransactions.status, 'PENDING'),
          lt(sandboxLoyaltyTransactions.createdAt, new Date(Date.now() - SANDBOX_HOLD_TTL_MS)),
        ),
      )
      .for('update');
    for (const hold of stale) await this.settleHold(tx, hold, 'FAILED');
  }
}
