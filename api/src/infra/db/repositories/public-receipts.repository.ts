import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { LoyaltyTxType } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { blockchainTransactions, creditOwnerships, loyaltyTransactions } from '../schema/credits.schema.js';
import { operations } from '../schema/operations.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { reversalMirrorKey } from './credits.repository.js';
import { copiesOfCommand } from './trace.repository.js';

export interface ReceiptIssuerRow {
  organizationId: string;
  name: string;
  logoUrl: string | null;
}

export interface VoucherReceiptRow {
  issuer: ReceiptIssuerRow;
  organizationEndUserId: string;
  voucherOwnershipId: string;
  status: (typeof voucherOwnerships.$inferSelect)['status'];
  /** The command still settling this copy: a claim or grant while RESERVED, a use while AVAILABLE. */
  pendingOperationId: string | null;
  claimedAt: Date;
  redeemedAt: Date | null;
  expiresAt: Date | null;
  title: string;
  description: string | null;
  discountType: string | null;
  discountValue: string | null;
  creditAccountId: string | null;
  /** The points paid, for a voucher claimed with points. */
  claimPoints: number | null;
  /** The reversal that gave a paid voucher's points back. */
  refund: { points: number | null; createdAt: Date } | null;
}

export interface TransactionReceiptRow {
  issuer: ReceiptIssuerRow;
  organizationEndUserId: string;
  creditAccountId: string | null;
  /** On a reversal: what it reversed. */
  reversedType: LoyaltyTxType | null;
}

/** What a Sui digest is the record of: a voucher copy (by its serial) or a points change. */
export type DigestSubjectRow = { kind: 'voucher'; serialCode: string } | { kind: 'transaction'; transactionId: string };

/**
 * Public receipts: finds the business behind a serial or a transaction id before anything is read
 * under its tenant. These lookups run as the connection's own role because the caller has no
 * organization yet; each returns only what a receipt shows, never a member's identity.
 */
@Injectable()
export class PublicReceiptsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async voucherBySerial(serialCode: string): Promise<VoucherReceiptRow | null> {
    const [row] = await this.db
      .select({
        organizationId: organizations.id,
        name: organizations.name,
        logoUrl: organizations.logoUrl,
        ownership: voucherOwnerships,
        title: vouchers.title,
        description: vouchers.description,
        discountType: vouchers.discountType,
        discountValue: vouchers.discountValue,
        creditAccountId: creditOwnerships.suiCreditAccountId,
        claimPoints: loyaltyTransactions.pointsAmount,
      })
      .from(voucherOwnerships)
      .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
      .innerJoin(organizations, eq(organizations.id, vouchers.organizationId))
      .leftJoin(creditOwnerships, eq(creditOwnerships.organizationEndUserId, voucherOwnerships.organizationEndUserId))
      .leftJoin(loyaltyTransactions, eq(loyaltyTransactions.id, voucherOwnerships.loyaltyTransactionId))
      .where(eq(voucherOwnerships.serialCode, serialCode))
      .limit(1);
    if (!row) return null;
    const { ownership } = row;
    const [refund] = ownership.loyaltyTransactionId
      ? await this.db
          .select({ points: loyaltyTransactions.pointsAmount, createdAt: loyaltyTransactions.createdAt })
          .from(loyaltyTransactions)
          .where(
            and(
              eq(loyaltyTransactions.reversesTransactionId, ownership.loyaltyTransactionId),
              eq(loyaltyTransactions.transactionType, 'REVERSAL'),
            ),
          )
          .limit(1)
      : [];
    return {
      issuer: { organizationId: row.organizationId, name: row.name, logoUrl: row.logoUrl },
      organizationEndUserId: ownership.organizationEndUserId,
      voucherOwnershipId: ownership.id,
      status: ownership.status,
      pendingOperationId: ownership.pendingOperationId,
      claimedAt: ownership.claimedAt,
      redeemedAt: ownership.redeemedAt,
      expiresAt: ownership.expiresAt,
      title: row.title,
      description: row.description,
      discountType: row.discountType,
      discountValue: row.discountValue,
      creditAccountId: row.creditAccountId ?? null,
      claimPoints: ownership.loyaltyTransactionId ? (row.claimPoints ?? null) : null,
      refund: refund ?? null,
    };
  }

  async transactionById(transactionId: string): Promise<TransactionReceiptRow | null> {
    const reversed = alias(loyaltyTransactions, 'reversed');
    const [row] = await this.db
      .select({
        organizationId: organizations.id,
        name: organizations.name,
        logoUrl: organizations.logoUrl,
        organizationEndUserId: loyaltyTransactions.organizationEndUserId,
        creditAccountId: creditOwnerships.suiCreditAccountId,
        reversedType: reversed.transactionType,
      })
      .from(loyaltyTransactions)
      .innerJoin(organizations, eq(organizations.id, loyaltyTransactions.organizationId))
      .leftJoin(creditOwnerships, eq(creditOwnerships.organizationEndUserId, loyaltyTransactions.organizationEndUserId))
      .leftJoin(reversed, eq(reversed.id, loyaltyTransactions.reversesTransactionId))
      .where(eq(loyaltyTransactions.id, transactionId))
      .limit(1);
    if (!row) return null;
    return {
      issuer: { organizationId: row.organizationId, name: row.name, logoUrl: row.logoUrl },
      organizationEndUserId: row.organizationEndUserId,
      creditAccountId: row.creditAccountId ?? null,
      reversedType: row.reversedType ?? null,
    };
  }
  /**
   * The receipt a Sui digest belongs to. A confirmed points change is found by its own record; one
   * that paid for a voucher is that voucher's claim, so it opens the voucher. Otherwise the digest
   * of a command OctaP sent for a business (a voucher grant or use, a reversal's mirror), which may
   * not be confirmed yet: its receipt then says the record is still on its way.
   */
  async subjectOfDigest(digest: string): Promise<DigestSubjectRow | null> {
    const [confirmed] = await this.db
      .select({ transactionId: loyaltyTransactions.id, serialCode: voucherOwnerships.serialCode })
      .from(loyaltyTransactions)
      .innerJoin(blockchainTransactions, eq(blockchainTransactions.id, loyaltyTransactions.blockchainTransactionId))
      .leftJoin(voucherOwnerships, eq(voucherOwnerships.loyaltyTransactionId, loyaltyTransactions.id))
      .where(eq(blockchainTransactions.digest, digest))
      .orderBy(asc(loyaltyTransactions.createdAt), asc(loyaltyTransactions.id))
      .limit(1);
    if (confirmed)
      return confirmed.serialCode
        ? { kind: 'voucher', serialCode: confirmed.serialCode }
        : { kind: 'transaction', transactionId: confirmed.transactionId };

    const [command] = await this.db
      .select({ idempotencyKey: operations.idempotencyKey, payload: operations.payload })
      .from(operations)
      .where(eq(operations.suiTxDigest, digest))
      .orderBy(asc(operations.createdAt))
      .limit(1);
    if (!command) return null;
    const [copyId] = copiesOfCommand(command.payload);
    if (copyId) {
      const [copy] = await this.db
        .select({ serialCode: voucherOwnerships.serialCode })
        .from(voucherOwnerships)
        .where(eq(voucherOwnerships.id, copyId))
        .limit(1);
      if (copy) return { kind: 'voucher', serialCode: copy.serialCode };
    }
    const payload = (command.payload ?? {}) as Record<string, unknown>;
    const mirrorPrefix = reversalMirrorKey('');
    const transactionId =
      (typeof payload.loyaltyTransactionId === 'string' && payload.loyaltyTransactionId) ||
      (typeof payload.reversalTransactionId === 'string' && payload.reversalTransactionId) ||
      (command.idempotencyKey.startsWith(mirrorPrefix) ? command.idempotencyKey.slice(mirrorPrefix.length) : null);
    return transactionId ? { kind: 'transaction', transactionId } : null;
  }
}
