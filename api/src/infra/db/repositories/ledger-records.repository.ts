import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, or, sql, type SQL } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { withTenant } from '../rls.js';
import { blockchainTransactions, creditOwnerships, loyaltyTransactions } from '../schema/credits.schema.js';
import { operations } from '../schema/operations.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { commandOfTransaction, commandProgressColumns, reversalMirrorKey } from './credits.repository.js';
import {
  VOUCHER_GRANT_COMMAND_TYPE,
  VOUCHER_PUBLISH_COMMAND_TYPE,
  VOUCHER_USE_COMMAND_TYPE,
} from './rewards.repository.js';

/** A durable command's progress, as `domain/credits/ledger-record` reads it. */
export interface CommandProgressRow {
  status: string;
  suiTxDigest: string | null;
  updatedAt: Date;
  /** Set once, when it became SUBMITTED. */
  confirmedAt?: Date | null;
  commandType?: string | null;
  createdAt?: Date | null;
  /** When the customer was shown it, and when its digest was recorded (the trace's timeline). */
  customerAskedAt?: Date | null;
  digestRecordedAt?: Date | null;
  errorMessage?: string | null;
}

/** A loyalty transaction with the chain transaction that confirmed it, if any. */
export interface ChainLinkedTransactionRow {
  transactionType: (typeof loyaltyTransactions.$inferSelect)['transactionType'];
  status: (typeof loyaltyTransactions.$inferSelect)['status'];
  digest: string | null;
  confirmedAt: Date | null;
  createdAt: Date;
  /** When it last changed: for a FAILED one, when it ended. */
  updatedAt?: Date;
  failureCode: (typeof loyaltyTransactions.$inferSelect)['failureCode'];
  /** The command it was accepted with: what it waits for while PENDING. */
  command: CommandProgressRow | null;
}

export interface VoucherTermsLedgerRow {
  voucherId: string;
  suiTermsId: string | null;
  publish: CommandProgressRow | null;
}

export interface VoucherOwnershipLedgerRow {
  voucherOwnershipId: string;
  voucherId: string;
  organizationEndUserId: string;
  /** The give or reissue reason, kept on the copy. */
  reason: string | null;
  suiTermsId: string | null;
  creditAccountId: string | null;
  /** Claimed with points: the REDEEM that paid for it. */
  claim: ChainLinkedTransactionRow | null;
  /** Granted for free: the grant command. */
  grant: CommandProgressRow | null;
  use: CommandProgressRow | null;
  /** The REVERSAL that refunded a paid claim, with its chain mirror. */
  refund: (ChainLinkedTransactionRow & { mirror: CommandProgressRow | null }) | null;
}

const progress = commandProgressColumns;

/**
 * The chain writes behind vouchers and members' vouchers, for the console's evidence views
 * (OCT-328). Read-only and tenant-scoped; `domain/credits/ledger-record` turns the rows into
 * ledger records. Commands are found by the subject id their payload carries, which is how the
 * workers that send them find their subject too.
 */
@Injectable()
export class LedgerRecordsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** Null when the voucher is not this organization's. */
  async voucherTerms(organizationId: string, voucherId: string): Promise<VoucherTermsLedgerRow | null> {
    return withTenant(this.db, organizationId, async (tx) => {
      const voucher = await tx.query.vouchers.findFirst({
        columns: { id: true, suiTermsId: true },
        where: and(eq(vouchers.organizationId, organizationId), eq(vouchers.id, voucherId)),
      });
      if (!voucher) return null;
      return {
        voucherId: voucher.id,
        suiTermsId: voucher.suiTermsId,
        publish: await latestCommand(tx, organizationId, VOUCHER_PUBLISH_COMMAND_TYPE, 'voucherId', voucher.id),
      };
    });
  }

  /** Null when the voucher is not this member's, or the member not this organization's. */
  async voucherOwnership(
    organizationId: string,
    organizationEndUserId: string,
    voucherOwnershipId: string,
  ): Promise<VoucherOwnershipLedgerRow | null> {
    return withTenant(this.db, organizationId, async (tx) => {
      const [found] = await tx
        .select({ ownership: voucherOwnerships, suiTermsId: vouchers.suiTermsId })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(
          and(
            eq(voucherOwnerships.id, voucherOwnershipId),
            eq(voucherOwnerships.organizationCustomerId, organizationEndUserId),
            eq(vouchers.organizationId, organizationId),
          ),
        );
      if (!found) return null;
      const { ownership } = found;
      const account = await tx.query.creditOwnerships.findFirst({
        columns: { suiCreditAccountId: true },
        where: eq(creditOwnerships.organizationCustomerId, organizationEndUserId),
      });
      const paid = ownership.loyaltyTransactionId;
      return {
        voucherOwnershipId: ownership.id,
        voucherId: ownership.voucherId,
        organizationEndUserId,
        reason: ownership.giveReason ?? ownership.reissueReason ?? null,
        suiTermsId: found.suiTermsId,
        creditAccountId: account?.suiCreditAccountId ?? null,
        claim: paid ? await chainLinkedTransaction(tx, eq(loyaltyTransactions.id, paid)) : null,
        grant: paid
          ? null
          : await latestCommand(tx, organizationId, VOUCHER_GRANT_COMMAND_TYPE, 'voucherOwnershipId', ownership.id),
        use: await latestVoucherUse(tx, organizationId, ownership.id),
        refund: paid ? await refundOf(tx, organizationId, paid) : null,
      };
    });
  }
}

async function latestCommand(
  tx: DrizzleDb,
  organizationId: string,
  commandType: string,
  payloadKey: string,
  subjectId: string,
): Promise<CommandProgressRow | null> {
  const [row] = await tx
    .select(progress)
    .from(operations)
    .where(
      and(
        eq(operations.tenantId, organizationId),
        eq(operations.commandType, commandType),
        sql`${operations.payload} ->> ${payloadKey} = ${subjectId}`,
      ),
    )
    .orderBy(desc(operations.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * The latest use of a voucher. A use of one voucher stores `voucherOwnershipId`; a use of several in
 * one transaction (OCT-218) stores them all in `voucherOwnershipIds`, so either shape matches.
 */
async function latestVoucherUse(
  tx: DrizzleDb,
  organizationId: string,
  voucherOwnershipId: string,
): Promise<CommandProgressRow | null> {
  const [row] = await tx
    .select(progress)
    .from(operations)
    .where(
      and(
        eq(operations.tenantId, organizationId),
        eq(operations.commandType, VOUCHER_USE_COMMAND_TYPE),
        or(
          sql`${operations.payload} ->> 'voucherOwnershipId' = ${voucherOwnershipId}`,
          sql`${operations.payload} -> 'voucherOwnershipIds' @> jsonb_build_array(${voucherOwnershipId}::text)`,
        ),
      ),
    )
    .orderBy(desc(operations.createdAt))
    .limit(1);
  return row ?? null;
}

async function chainLinkedTransaction(
  tx: DrizzleDb,
  where: SQL | undefined,
): Promise<(ChainLinkedTransactionRow & { id: string }) | null> {
  const [row] = await tx
    .select({
      id: loyaltyTransactions.id,
      transactionType: loyaltyTransactions.transactionType,
      status: loyaltyTransactions.status,
      digest: blockchainTransactions.digest,
      confirmedAt: blockchainTransactions.confirmedAt,
      createdAt: loyaltyTransactions.createdAt,
      updatedAt: loyaltyTransactions.updatedAt,
      failureCode: loyaltyTransactions.failureCode,
      command: commandProgressColumns,
    })
    .from(loyaltyTransactions)
    .leftJoin(blockchainTransactions, eq(blockchainTransactions.id, loyaltyTransactions.blockchainTransactionId))
    .leftJoin(operations, commandOfTransaction)
    .where(where)
    .limit(1);
  return row ?? null;
}

async function refundOf(tx: DrizzleDb, organizationId: string, paidTransactionId: string) {
  const refund = await chainLinkedTransaction(
    tx,
    and(
      eq(loyaltyTransactions.reversesTransactionId, paidTransactionId),
      eq(loyaltyTransactions.transactionType, 'REVERSAL'),
    ),
  );
  if (!refund) return null;
  const [mirror] = await tx
    .select(progress)
    .from(operations)
    .where(and(eq(operations.tenantId, organizationId), eq(operations.idempotencyKey, reversalMirrorKey(refund.id))));
  return { ...refund, mirror: mirror ?? null };
}
