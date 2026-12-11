import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, max, min, sql } from 'drizzle-orm';
import type { EvidenceAuditFact, EvidenceLedgerFact, EvidenceVoucherFact } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { auditLog } from '../schema/audit.schema.js';
import { blockchainTransactions, loyaltyTransactions } from '../schema/credits.schema.js';
import { evidencePeriods } from '../schema/evidence.schema.js';
import { operations } from '../schema/operations.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { withTenant } from '../rls.js';
import { REVERSAL_MIRROR_KEY_PREFIX } from './credits.repository.js';
import { VOUCHER_GRANT_COMMAND_TYPE, VOUCHER_USE_COMMAND_TYPE } from './rewards.repository.js';

/**
 * Which facts a period holds: `v1`, sealed before vouchers were, or `v2`. A period keeps the
 * format it was sealed in, so a check rebuilds it the same way.
 */
export type EvidenceFormat = 'v1' | 'v2';

/** The voucher commands a v2 period holds, by the copy their payload names. */
const VOUCHER_COMMANDS = [VOUCHER_GRANT_COMMAND_TYPE, VOUCHER_USE_COMMAND_TYPE];

export type EvidencePeriodRow = typeof evidencePeriods.$inferSelect;
export type NewEvidencePeriod = Omit<
  typeof evidencePeriods.$inferInsert,
  'id' | 'status' | 'createdAt' | 'updatedAt' | 'sealObjectId' | 'sealDigest' | 'sealedAt'
>;

/**
 * Evidence periods (OCT-77) and the facts they seal. The fact reads are the one definition of what
 * a period contains: the worker seals what they return, and a later bundle or check rebuilds the
 * period from them again.
 */
@Injectable()
export class EvidenceRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * The period's ledger facts: loyalty transactions whose Sui transaction was confirmed in
   * `[start, end)`, in confirmation order. Only fields that never change once confirmed. Sandbox
   * activity has tables of its own, so it never appears. v2 also holds reversals mirrored on the
   * chain afterwards, by their mirror's digest and first confirmation (`operations.confirmed_at`).
   */
  async ledgerFacts(
    db: DrizzleDb,
    organizationId: string,
    start: Date,
    end: Date,
    format: EvidenceFormat = 'v1',
  ): Promise<EvidenceLedgerFact[]> {
    const own = await this.ownChainFacts(db, organizationId, start, end);
    if (format === 'v1') return own;
    const mirrored = await this.mirroredReversalFacts(db, organizationId, start, end);
    return [...own, ...mirrored].sort(byConfirmation);
  }

  /** v1's ledger: transactions with a chain transaction of their own, in the database's order. */
  private ownChainFacts(db: DrizzleDb, organizationId: string, start: Date, end: Date): Promise<EvidenceLedgerFact[]> {
    return withTenant(db, organizationId, async (tx) => {
      const rows = await tx
        .select({
          id: loyaltyTransactions.id,
          type: loyaltyTransactions.transactionType,
          pointsAmount: loyaltyTransactions.pointsAmount,
          purchaseAmount: loyaltyTransactions.purchaseAmount,
          memberId: loyaltyTransactions.organizationEndUserId,
          receiptReference: loyaltyTransactions.receiptReference,
          reversesTransactionId: loyaltyTransactions.reversesTransactionId,
          digest: blockchainTransactions.digest,
          confirmedAt: blockchainTransactions.confirmedAt,
        })
        .from(loyaltyTransactions)
        .innerJoin(blockchainTransactions, eq(blockchainTransactions.id, loyaltyTransactions.blockchainTransactionId))
        .where(
          and(
            eq(loyaltyTransactions.organizationId, organizationId),
            eq(blockchainTransactions.status, 'CONFIRMED'),
            gte(blockchainTransactions.confirmedAt, start),
            lt(blockchainTransactions.confirmedAt, end),
          ),
        )
        .orderBy(asc(blockchainTransactions.confirmedAt), asc(loyaltyTransactions.id));
      return rows.map((row) => ({ ...row, confirmedAt: row.confirmedAt!.toISOString() }));
    });
  }

  /** Reversals whose chain write is a mirror command confirmed in `[start, end)` (OCT-50). */
  private mirroredReversalFacts(
    db: DrizzleDb,
    organizationId: string,
    start: Date,
    end: Date,
  ): Promise<EvidenceLedgerFact[]> {
    return withTenant(db, organizationId, async (tx) => {
      const rows = await tx
        .select({
          id: loyaltyTransactions.id,
          type: loyaltyTransactions.transactionType,
          pointsAmount: loyaltyTransactions.pointsAmount,
          purchaseAmount: loyaltyTransactions.purchaseAmount,
          memberId: loyaltyTransactions.organizationEndUserId,
          receiptReference: loyaltyTransactions.receiptReference,
          reversesTransactionId: loyaltyTransactions.reversesTransactionId,
          digest: operations.suiTxDigest,
          confirmedAt: operations.confirmedAt,
        })
        .from(operations)
        .innerJoin(
          loyaltyTransactions,
          and(
            eq(loyaltyTransactions.organizationId, operations.tenantId),
            eq(operations.idempotencyKey, sql`${REVERSAL_MIRROR_KEY_PREFIX} || ${loyaltyTransactions.id}::text`),
          ),
        )
        .where(
          and(
            eq(operations.tenantId, organizationId),
            gte(operations.confirmedAt, start),
            lt(operations.confirmedAt, end),
            eq(operations.status, 'SUBMITTED'),
            isNotNull(operations.suiTxDigest),
            eq(loyaltyTransactions.transactionType, 'REVERSAL'),
            isNull(loyaltyTransactions.blockchainTransactionId),
          ),
        );
      return rows.map((row) => ({ ...row, digest: row.digest!, confirmedAt: row.confirmedAt!.toISOString() }));
    });
  }

  /**
   * The period's voucher facts (manifest v2), in confirmation order: grants and uses by their
   * command's first confirmation, claims and refunds by the points transaction in `ledger` (this
   * period's v2 ledger facts) that paid or gave back. A use of several copies is one fact per copy.
   */
  voucherFacts(
    db: DrizzleDb,
    organizationId: string,
    start: Date,
    end: Date,
    ledger: readonly EvidenceLedgerFact[],
  ): Promise<EvidenceVoucherFact[]> {
    return withTenant(db, organizationId, async (tx) => {
      const commands = await tx
        .select({
          commandType: operations.commandType,
          payload: operations.payload,
          digest: operations.suiTxDigest,
          confirmedAt: operations.confirmedAt,
        })
        .from(operations)
        .where(
          and(
            eq(operations.tenantId, organizationId),
            gte(operations.confirmedAt, start),
            lt(operations.confirmedAt, end),
            eq(operations.status, 'SUBMITTED'),
            isNotNull(operations.suiTxDigest),
            inArray(operations.commandType, VOUCHER_COMMANDS),
          ),
        );
      const written = commands.flatMap((command) =>
        copiesOf(command.payload).map((copyId) => ({
          kind: command.commandType === VOUCHER_GRANT_COMMAND_TYPE ? ('GRANT' as const) : ('USE' as const),
          copyId,
          transactionId: null,
          digest: command.digest!,
          confirmedAt: command.confirmedAt!.toISOString(),
        })),
      );

      const byId = new Map(ledger.map((fact) => [fact.id, fact]));
      const paidIds = ledger.filter((fact) => fact.type === 'REDEEM').map((fact) => fact.id);
      const refunds = ledger.filter((fact) => fact.type === 'REVERSAL' && fact.reversesTransactionId);
      const paidFor = [...paidIds, ...refunds.map((fact) => fact.reversesTransactionId!)];
      const copiesCols = {
        id: voucherOwnerships.id,
        voucherId: voucherOwnerships.voucherId,
        memberId: voucherOwnerships.organizationEndUserId,
        loyaltyTransactionId: voucherOwnerships.loyaltyTransactionId,
      };
      const ofOrganization = eq(vouchers.organizationId, organizationId);
      const paidCopies = paidFor.length
        ? await tx
            .select(copiesCols)
            .from(voucherOwnerships)
            .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
            .where(and(ofOrganization, inArray(voucherOwnerships.loyaltyTransactionId, [...new Set(paidFor)])))
        : [];
      const commandCopyIds = [...new Set(written.map((fact) => fact.copyId))];
      const commandCopies = commandCopyIds.length
        ? await tx
            .select(copiesCols)
            .from(voucherOwnerships)
            .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
            .where(and(ofOrganization, inArray(voucherOwnerships.id, commandCopyIds)))
        : [];
      const copies = new Map(commandCopies.map((copy) => [copy.id, copy]));
      const copyPaidBy = new Map(paidCopies.map((copy) => [copy.loyaltyTransactionId!, copy]));

      const facts: EvidenceVoucherFact[] = [];
      for (const fact of written) {
        const copy = copies.get(fact.copyId);
        if (!copy) continue;
        facts.push(voucherFact(fact.kind, copy, null, fact.digest, fact.confirmedAt));
      }
      for (const id of paidIds) {
        const copy = copyPaidBy.get(id);
        const paid = byId.get(id)!;
        if (copy) facts.push(voucherFact('CLAIM', copy, id, paid.digest, paid.confirmedAt));
      }
      for (const refund of refunds) {
        const copy = copyPaidBy.get(refund.reversesTransactionId!);
        if (copy) facts.push(voucherFact('REFUND', copy, refund.id, refund.digest, refund.confirmedAt));
      }
      return facts.sort(
        (a, b) =>
          compare(a.confirmedAt, b.confirmedAt) || compare(a.voucherCopyId, b.voucherCopyId) || compare(a.kind, b.kind),
      );
    });
  }

  /** The period's audit log rows (OCT-333), written in `[start, end)`, in log order. */
  auditFacts(db: DrizzleDb, organizationId: string, start: Date, end: Date): Promise<EvidenceAuditFact[]> {
    return withTenant(db, organizationId, async (tx) => {
      const rows = await tx
        .select({
          id: auditLog.id,
          occurredAt: auditLog.occurredAt,
          actorType: auditLog.actorType,
          actorId: auditLog.actorId,
          action: auditLog.action,
          targetType: auditLog.targetType,
          targetId: auditLog.targetId,
          requestId: auditLog.requestId,
          changes: auditLog.changes,
        })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.organizationId, organizationId),
            gte(auditLog.occurredAt, start),
            lt(auditLog.occurredAt, end),
          ),
        )
        .orderBy(asc(auditLog.sequence));
      return rows.map((row) => ({
        ...row,
        occurredAt: row.occurredAt.toISOString(),
        changes: (row.changes as Record<string, unknown> | null) ?? null,
      }));
    });
  }

  /** When the organization's first activity at or after `from` happened, or null if none yet. */
  async firstActivityFrom(organizationId: string, from: Date): Promise<Date | null> {
    return withTenant(this.db, organizationId, async (tx) => {
      const [ledger] = await tx
        .select({ at: min(blockchainTransactions.confirmedAt) })
        .from(loyaltyTransactions)
        .innerJoin(blockchainTransactions, eq(blockchainTransactions.id, loyaltyTransactions.blockchainTransactionId))
        .where(
          and(
            eq(loyaltyTransactions.organizationId, organizationId),
            eq(blockchainTransactions.status, 'CONFIRMED'),
            gte(blockchainTransactions.confirmedAt, from),
          ),
        );
      const [audit] = await tx
        .select({ at: min(auditLog.occurredAt) })
        .from(auditLog)
        .where(and(eq(auditLog.organizationId, organizationId), gte(auditLog.occurredAt, from)));
      // A voucher command or a mirrored reversal may be confirmed before any other activity.
      const [command] = await tx
        .select({ at: min(operations.confirmedAt) })
        .from(operations)
        .where(and(eq(operations.tenantId, organizationId), gte(operations.confirmedAt, from)));
      const times = [ledger?.at, audit?.at, command?.at].filter((at): at is Date => at instanceof Date);
      return times.length ? new Date(Math.min(...times.map((at) => at.getTime()))) : null;
    });
  }

  async organizationIds(): Promise<string[]> {
    const rows = await this.db.select({ id: organizations.id }).from(organizations).orderBy(asc(organizations.id));
    return rows.map((row) => row.id);
  }

  async latest(organizationId: string): Promise<EvidencePeriodRow | null> {
    const [row] = await this.db
      .select()
      .from(evidencePeriods)
      .where(eq(evidencePeriods.organizationId, organizationId))
      .orderBy(desc(evidencePeriods.periodStart))
      .limit(1);
    return row ?? null;
  }

  async insert(period: NewEvidencePeriod): Promise<EvidencePeriodRow> {
    const [row] = await this.db.insert(evidencePeriods).values(period).returning();
    return row;
  }

  async markSealed(
    id: string,
    seal: { sealObjectId: string; sealDigest: string | null; sealedAt: Date },
  ): Promise<void> {
    await this.db
      .update(evidencePeriods)
      .set({ ...seal, status: 'SEALED', updatedAt: new Date() })
      .where(and(eq(evidencePeriods.id, id), eq(evidencePeriods.status, 'SEALING')));
  }

  /** Sealed periods whose copy is not on Walrus yet, oldest first. */
  async pendingArchives(limit: number): Promise<EvidencePeriodRow[]> {
    return this.db
      .select()
      .from(evidencePeriods)
      .where(and(eq(evidencePeriods.archiveStatus, 'PENDING'), eq(evidencePeriods.status, 'SEALED')))
      .orderBy(asc(evidencePeriods.sealedAt))
      .limit(limit);
  }

  async updateArchive(
    id: string,
    archive: Partial<
      Pick<EvidencePeriodRow, 'archiveStatus' | 'archiveFileId' | 'walrusBlobId' | 'archivedAt' | 'archiveError'>
    >,
  ): Promise<void> {
    await this.db
      .update(evidencePeriods)
      .set({ ...archive, updatedAt: new Date() })
      .where(eq(evidencePeriods.id, id));
  }

  /** Newest first, keyset-paged by row id. Null when the cursor is not one of this organization's periods. */
  async page(tx: DrizzleDb, organizationId: string, limit: number, cursor?: string) {
    return withTenant(tx, organizationId, async (t) => {
      const owner = eq(evidencePeriods.organizationId, organizationId);
      if (cursor) {
        const [anchor] = await t
          .select({ id: evidencePeriods.id })
          .from(evidencePeriods)
          .where(and(owner, eq(evidencePeriods.id, cursor)));
        if (!anchor) return null;
      }
      const rows = await t
        .select()
        .from(evidencePeriods)
        .where(
          and(
            owner,
            cursor
              ? sql`${evidencePeriods.periodStart} < (select p.period_start from ${evidencePeriods} p where p.id = ${cursor})`
              : undefined,
          ),
        )
        .orderBy(desc(evidencePeriods.periodStart))
        .limit(limit + 1);
      const more = rows.length > limit;
      if (more) rows.pop();
      const [summary] = await t
        .select({ sealedThrough: max(evidencePeriods.periodEnd), periodCount: count() })
        .from(evidencePeriods)
        .where(and(owner, eq(evidencePeriods.status, 'SEALED')));
      return {
        rows,
        nextCursor: more ? rows.at(-1)!.id : null,
        sealedThrough: summary?.sealedThrough ?? null,
        periodCount: Number(summary?.periodCount ?? 0),
      };
    });
  }

  async get(tx: DrizzleDb, organizationId: string, periodId: string): Promise<EvidencePeriodRow | null> {
    return withTenant(tx, organizationId, async (t) => {
      const [row] = await t
        .select()
        .from(evidencePeriods)
        .where(and(eq(evidencePeriods.organizationId, organizationId), eq(evidencePeriods.id, periodId)));
      return row ?? null;
    });
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** v2's ledger order: by confirmation, then id. */
function byConfirmation(a: EvidenceLedgerFact, b: EvidenceLedgerFact): number {
  return compare(a.confirmedAt, b.confirmedAt) || compare(a.id, b.id);
}

/** The copies a voucher command names: one, or several for a use of many (OCT-218). */
function copiesOf(payload: unknown): string[] {
  const fields = (payload ?? {}) as Record<string, unknown>;
  const one = typeof fields.voucherOwnershipId === 'string' ? [fields.voucherOwnershipId] : [];
  const many = Array.isArray(fields.voucherOwnershipIds)
    ? fields.voucherOwnershipIds.filter((id): id is string => typeof id === 'string')
    : [];
  return [...new Set([...one, ...many])];
}

function voucherFact(
  kind: EvidenceVoucherFact['kind'],
  copy: { id: string; voucherId: string; memberId: string },
  transactionId: string | null,
  digest: string,
  confirmedAt: string,
): EvidenceVoucherFact {
  return {
    kind,
    voucherCopyId: copy.id,
    voucherId: copy.voucherId,
    memberId: copy.memberId,
    transactionId,
    digest,
    confirmedAt,
  };
}
