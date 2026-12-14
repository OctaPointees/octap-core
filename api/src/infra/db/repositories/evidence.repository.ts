import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, max, min, sql } from 'drizzle-orm';
import type {
  EvidenceArchiveAnchor,
  EvidenceAuditFact,
  EvidenceLedgerFact,
  EvidenceVoucherFact,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { auditLog } from '../schema/audit.schema.js';
import { blockchainTransactions, loyaltyTransactions } from '../schema/credits.schema.js';
import { evidenceDriveConnections, evidencePeriods } from '../schema/evidence.schema.js';
import { operations } from '../schema/operations.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { withTenant } from '../rls.js';
import { VOUCHER_GRANT_COMMAND_TYPE, VOUCHER_USE_COMMAND_TYPE } from './rewards.repository.js';

/**
 * Which facts a period holds: `v1`, sealed before vouchers were; `v2`; or `v3`, which also names
 * earlier periods' Walrus copies. A period keeps the format it was sealed in, so a check rebuilds
 * it the same way.
 */
export type EvidenceFormat = 'v1' | 'v2' | 'v3';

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
   * activity has tables of its own, so it never appears. The same in v1 and v2: a reversal mirrored
   * on the chain is linked to its chain transaction before its mirror is marked done (OCT-50), so it
   * is here like any other transaction.
   */
  ledgerFacts(db: DrizzleDb, organizationId: string, start: Date, end: Date): Promise<EvidenceLedgerFact[]> {
    return withTenant(db, organizationId, async (tx) => {
      const rows = await tx
        .select({
          id: loyaltyTransactions.id,
          type: loyaltyTransactions.transactionType,
          pointsAmount: loyaltyTransactions.pointsAmount,
          purchaseAmount: loyaltyTransactions.purchaseAmount,
          memberId: loyaltyTransactions.organizationCustomerId,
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

  /**
   * The period's voucher facts (manifest v2), in confirmation order: grants and uses by their
   * command's first confirmation, claims and refunds by the points transaction in `ledger` (this
   * period's ledger facts) that paid or gave back. A use of several copies is one fact per copy.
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
        memberId: voucherOwnerships.organizationCustomerId,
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
      // A voucher command (a worker's grant leaves no audit row) may be confirmed before any other activity.
      const [command] = await tx
        .select({ at: min(operations.confirmedAt) })
        .from(operations)
        .where(
          and(
            eq(operations.tenantId, organizationId),
            gte(operations.confirmedAt, from),
            inArray(operations.commandType, VOUCHER_COMMANDS),
          ),
        );
      const times = [ledger?.at, audit?.at, command?.at].filter((at): at is Date => at instanceof Date);
      return times.length ? new Date(Math.min(...times.map((at) => at.getTime()))) : null;
    });
  }

  /**
   * Gives a confirmation time to commands marked SUBMITTED without one: by code that predates
   * `confirmed_at`, still running while a deploy rolls out. Now is after every sealed period (a
   * period is sealed only once it has ended), so this never adds a fact to a sealed day. Run before
   * sealing. Returns how many it stamped.
   */
  async stampUnconfirmed(): Promise<number> {
    const rows = await this.db
      .update(operations)
      .set({ confirmedAt: sql`now()` })
      .where(and(eq(operations.status, 'SUBMITTED'), isNull(operations.confirmedAt)))
      .returning({ id: operations.id });
    return rows.length;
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

  /**
   * The organization's copies on Walrus that no seal names yet, of periods before `before`, oldest
   * first. The next period recorded names them (manifest v3).
   */
  async unanchoredArchives(
    organizationId: string,
    before: Date,
    limit: number,
  ): Promise<(EvidenceArchiveAnchor & { periodId: string })[]> {
    const rows = await this.db
      .select({
        periodId: evidencePeriods.id,
        periodStart: evidencePeriods.periodStart,
        walrusBlobId: evidencePeriods.walrusBlobId,
      })
      .from(evidencePeriods)
      .where(
        and(
          eq(evidencePeriods.organizationId, organizationId),
          eq(evidencePeriods.archiveStatus, 'ARCHIVED'),
          isNull(evidencePeriods.anchoredInPeriodId),
          isNotNull(evidencePeriods.walrusBlobId),
          lt(evidencePeriods.periodStart, before),
        ),
      )
      .orderBy(asc(evidencePeriods.periodStart))
      .limit(limit);
    return rows.map((row) => ({
      periodId: row.periodId,
      periodStart: row.periodStart.toISOString(),
      walrusBlobId: row.walrusBlobId!,
    }));
  }

  /**
   * Records a period about to be sealed, and marks the periods whose copies its manifest names as
   * named by it, in one transaction: a copy is named by exactly one seal. The period is retried
   * until sealed with this same manifest, so marking them now is final.
   */
  async insert(period: NewEvidencePeriod, anchoredPeriodIds: readonly string[] = []): Promise<EvidencePeriodRow> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.insert(evidencePeriods).values(period).returning();
      if (anchoredPeriodIds.length) {
        const marked = await tx
          .update(evidencePeriods)
          .set({ anchoredInPeriodId: row.id, updatedAt: new Date() })
          .where(
            and(
              eq(evidencePeriods.organizationId, period.organizationId),
              inArray(evidencePeriods.id, [...anchoredPeriodIds]),
              isNull(evidencePeriods.anchoredInPeriodId),
            ),
          )
          .returning({ id: evidencePeriods.id });
        // A copy already named by another period, or not this organization's: record nothing, so
        // no copy is ever named twice. The next run reads the copies again.
        if (marked.length !== new Set(anchoredPeriodIds).size)
          throw new Error(
            `Evidence period ${period.periodStart.toISOString()} of ${period.organizationId}: ${marked.length} of ${anchoredPeriodIds.length} copies could be marked as named`,
          );
      }
      return row;
    });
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

  /**
   * The organization's sealed periods not yet saved to its Drive, oldest first. A period OctaP's own
   * check found changed since sealing is left out: what is saved must be exactly what was sealed.
   */
  async unsavedToDrive(organizationId: string, limit: number): Promise<EvidencePeriodRow[]> {
    return this.db
      .select()
      .from(evidencePeriods)
      .where(
        and(
          eq(evidencePeriods.organizationId, organizationId),
          eq(evidencePeriods.status, 'SEALED'),
          isNull(evidencePeriods.driveSavedAt),
          sql`${evidencePeriods.checkMatches} is distinct from false`,
        ),
      )
      .orderBy(asc(evidencePeriods.periodStart))
      .limit(limit);
  }

  /**
   * Records the period's folder, only while the organization still saves into `rootFolderId`.
   * False once the Owner changed folder or disconnected: the run that made it stops there.
   */
  async setDriveFolder(id: string, driveFolderId: string, rootFolderId: string): Promise<boolean> {
    const updated = await this.db
      .update(evidencePeriods)
      .set({ driveFolderId, updatedAt: new Date() })
      .where(
        and(
          eq(evidencePeriods.id, id),
          sql`exists (select 1 from ${evidenceDriveConnections} where ${evidenceDriveConnections.organizationId} = ${evidencePeriods.organizationId} and ${evidenceDriveConnections.rootFolderId} = ${rootFolderId} and ${evidenceDriveConnections.state} = 'CONNECTED')`,
        ),
      )
      .returning({ id: evidencePeriods.id });
    return updated.length > 0;
  }

  /**
   * Marks the period saved into `driveFolderId`, unless the Owner changed folder (or disconnected)
   * meanwhile: that cleared its saved state, and it is saved again into the new folder.
   */
  async markDriveSaved(id: string, driveFolderId: string, at: Date): Promise<void> {
    await this.db
      .update(evidencePeriods)
      .set({ driveSavedAt: at, updatedAt: at })
      .where(and(eq(evidencePeriods.id, id), eq(evidencePeriods.driveFolderId, driveFolderId)));
  }

  /** Sealed periods OctaP has not checked against their seal since `before`, never-checked first. */
  async dueForCheck(before: Date, limit: number): Promise<EvidencePeriodRow[]> {
    return this.db
      .select()
      .from(evidencePeriods)
      .where(
        and(
          eq(evidencePeriods.status, 'SEALED'),
          sql`(${evidencePeriods.checkedAt} is null or ${evidencePeriods.checkedAt} < ${before.toISOString()})`,
        ),
      )
      .orderBy(sql`${evidencePeriods.checkedAt} asc nulls first`)
      .limit(limit);
  }

  async recordCheck(id: string, matches: boolean, at: Date): Promise<void> {
    await this.db
      .update(evidencePeriods)
      .set({ checkMatches: matches, checkedAt: at, updatedAt: at })
      .where(eq(evidencePeriods.id, id));
  }

  /**
   * For the Drive status: how many sealed periods are still to be saved, and the latest one saved.
   * A period the daily check found changed is never saved, so it is not waiting either.
   */
  async driveProgress(tx: DrizzleDb, organizationId: string) {
    return withTenant(tx, organizationId, async (t) => {
      const sealed = and(eq(evidencePeriods.organizationId, organizationId), eq(evidencePeriods.status, 'SEALED'));
      const [pending] = await t
        .select({ total: count() })
        .from(evidencePeriods)
        .where(
          and(
            sealed,
            isNull(evidencePeriods.driveSavedAt),
            sql`${evidencePeriods.checkMatches} is distinct from false`,
          ),
        );
      const [last] = await t
        .select({ periodStart: evidencePeriods.periodStart, savedAt: evidencePeriods.driveSavedAt })
        .from(evidencePeriods)
        .where(and(sealed, isNotNull(evidencePeriods.driveSavedAt)))
        .orderBy(desc(evidencePeriods.periodStart))
        .limit(1);
      return {
        pendingCount: Number(pending?.total ?? 0),
        lastSavedPeriodStart: last?.periodStart ?? null,
        lastSavedAt: last?.savedAt ?? null,
      };
    });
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
        .select({
          sealedThrough: max(evidencePeriods.periodEnd),
          periodCount: count(),
          changedPeriodCount: sql<number>`count(*) filter (where ${evidencePeriods.checkMatches} = false)`,
          lastCheckedAt: max(evidencePeriods.checkedAt),
        })
        .from(evidencePeriods)
        .where(and(owner, eq(evidencePeriods.status, 'SEALED')));
      return {
        rows,
        nextCursor: more ? rows.at(-1)!.id : null,
        sealedThrough: summary?.sealedThrough ?? null,
        periodCount: Number(summary?.periodCount ?? 0),
        changedPeriodCount: Number(summary?.changedPeriodCount ?? 0),
        lastCheckedAt: summary?.lastCheckedAt ?? null,
      };
    });
  }

  /** Every sealed period of the organization, oldest first: its evidence history. */
  async sealedPeriods(tx: DrizzleDb, organizationId: string): Promise<EvidencePeriodRow[]> {
    return withTenant(tx, organizationId, (t) =>
      t
        .select()
        .from(evidencePeriods)
        .where(and(eq(evidencePeriods.organizationId, organizationId), eq(evidencePeriods.status, 'SEALED')))
        .orderBy(asc(evidencePeriods.periodStart)),
    );
  }

  /** Where the period is that names a copy, for the period's detail. */
  async anchoringPeriod(
    tx: DrizzleDb,
    organizationId: string,
    periodId: string,
  ): Promise<{ periodId: string; periodStart: Date } | null> {
    return withTenant(tx, organizationId, async (t) => {
      const [row] = await t
        .select({ periodId: evidencePeriods.id, periodStart: evidencePeriods.periodStart })
        .from(evidencePeriods)
        .where(and(eq(evidencePeriods.organizationId, organizationId), eq(evidencePeriods.id, periodId)));
      return row ?? null;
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
