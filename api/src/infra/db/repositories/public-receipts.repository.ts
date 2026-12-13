import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { LoyaltyTxType } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { creditOwnerships, loyaltyTransactions } from '../schema/credits.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { unrecognisedSide } from './unrecognised-side.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';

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
  /** The side of an unrecognised activity this line is (T-L2), from its metadata. */
  unrecognised: 'TAKEN' | 'RETURNED' | null;
}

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
      .leftJoin(creditOwnerships, eq(creditOwnerships.organizationCustomerId, voucherOwnerships.organizationCustomerId))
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
      organizationEndUserId: ownership.organizationCustomerId,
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
        organizationEndUserId: loyaltyTransactions.organizationCustomerId,
        creditAccountId: creditOwnerships.suiCreditAccountId,
        reversedType: reversed.transactionType,
        unrecognised: unrecognisedSide,
      })
      .from(loyaltyTransactions)
      .innerJoin(organizations, eq(organizations.id, loyaltyTransactions.organizationId))
      .leftJoin(
        creditOwnerships,
        eq(creditOwnerships.organizationCustomerId, loyaltyTransactions.organizationCustomerId),
      )
      .leftJoin(reversed, eq(reversed.id, loyaltyTransactions.reversesTransactionId))
      .where(eq(loyaltyTransactions.id, transactionId))
      .limit(1);
    if (!row) return null;
    return {
      issuer: { organizationId: row.organizationId, name: row.name, logoUrl: row.logoUrl },
      organizationEndUserId: row.organizationEndUserId,
      creditAccountId: row.creditAccountId ?? null,
      reversedType: row.reversedType ?? null,
      unrecognised: row.unrecognised ?? null,
    };
  }
}
