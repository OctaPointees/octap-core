import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { withTenant } from '../rls.js';
import { auditLog } from '../schema/audit.schema.js';
import { blockchainTransactions, loyaltyTransactions } from '../schema/credits.schema.js';
import { organizationEvents } from '../schema/events.schema.js';
import { operations } from '../schema/operations.schema.js';
import { apiCredentials } from '../schema/organizations.schema.js';
import { apiRequestLogs } from '../schema/request-logs.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { webhookDeliveries } from '../schema/webhooks.schema.js';
import { reversalMirrorKey } from './credits.repository.js';
import type { CommandProgressRow } from './ledger-records.repository.js';

/** A fact the trace can follow. */
export type TraceSubjectRow =
  { type: 'transaction'; id: string } | { type: 'voucherCopy'; id: string; voucherId: string };

export interface TraceTransactionRow {
  id: string;
  organizationEndUserId: string;
  transactionType: (typeof loyaltyTransactions.$inferSelect)['transactionType'];
  pointsAmount: number;
  status: (typeof loyaltyTransactions.$inferSelect)['status'];
  receiptReference: string | null;
  createdAt: Date;
  digest: string | null;
  confirmedAt: Date | null;
  /** A reversal's chain mirror. */
  mirror: CommandProgressRow | null;
}

export interface TraceVoucherCopyRow {
  id: string;
  voucherId: string;
  voucherTitle: string;
  serialCode: string;
  status: (typeof voucherOwnerships.$inferSelect)['status'];
  organizationEndUserId: string;
  claimedAt: Date;
  /** The REDEEM that paid for it; null for a free grant. */
  claimTransactionId: string | null;
  /** The REVERSAL that refunded a paid claim. */
  refundTransactionId: string | null;
}

/** An audit row about a subject: who did it, in which call, and the event it recorded. */
export interface TraceAuditRow {
  action: string;
  targetType: string;
  targetId: string | null;
  actorType: (typeof auditLog.$inferSelect)['actorType'];
  requestId: string | null;
  eventId: string | null;
  occurredAt: Date;
}

export interface TraceCallRow {
  requestId: string;
  method: string;
  path: string;
  statusCode: number;
  latencyMs: number;
  credentialId: string;
  credentialName: string;
  credentialKeyPrefix: string;
  createdAt: Date;
}

export interface TraceDeliveryRow {
  id: string;
  endpointId: string;
  eventType: string;
  status: (typeof webhookDeliveries.$inferSelect)['status'];
  attemptCount: number;
  lastResponseStatus: number | null;
  createdAt: Date;
}

/** The longest list of matches a key returns before the console asks the user to choose. */
const MAX_MATCHES = 20;

/**
 * The reads behind Trace by one key (T-C4). Every read runs under the organization's RLS context
 * and also filters on the organization itself, so another organization's rows are invisible twice
 * over. A key is matched against one kind of id at a time; the first kind that matches wins.
 */
@Injectable()
export class TraceRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  private tenant<T>(organizationId: string, work: (tx: DrizzleDb) => Promise<T>): Promise<T> {
    return withTenant(this.db, organizationId, work);
  }

  /** The facts an API call wrote, from the audit rows that carry its request id. */
  async subjectsOfRequest(organizationId: string, requestId: string): Promise<TraceSubjectRow[]> {
    return this.tenant(organizationId, async (tx) => {
      const rows = await tx
        .select({ targetType: auditLog.targetType, targetId: auditLog.targetId })
        .from(auditLog)
        .where(and(eq(auditLog.organizationId, organizationId), eq(auditLog.requestId, requestId)))
        .orderBy(asc(auditLog.sequence))
        .limit(MAX_MATCHES * 2);
      const copies = rows.filter((row) => row.targetType === 'voucher_ownership').map((row) => row.targetId!);
      const transactions = rows.filter((row) => row.targetType === 'loyalty_transaction').map((row) => row.targetId!);
      return this.subjects(tx, organizationId, transactions, copies);
    });
  }

  async subjectsOfTransactionId(organizationId: string, id: string): Promise<TraceSubjectRow[]> {
    return this.tenant(organizationId, (tx) => this.subjects(tx, organizationId, [id], []));
  }

  async subjectsOfVoucherCopyId(organizationId: string, id: string): Promise<TraceSubjectRow[]> {
    return this.tenant(organizationId, (tx) => this.subjects(tx, organizationId, [], [id]));
  }

  async subjectsOfSerial(organizationId: string, serialCode: string): Promise<TraceSubjectRow[]> {
    return this.tenant(organizationId, async (tx) => {
      const rows = await tx
        .select({ id: voucherOwnerships.id })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(and(eq(voucherOwnerships.serialCode, serialCode), eq(vouchers.organizationId, organizationId)));
      return this.subjects(
        tx,
        organizationId,
        [],
        rows.map((row) => row.id),
      );
    });
  }

  /** A Sui digest: a confirmed transaction's, or a command's (a pending earn, a grant, a use, a mirror). */
  async subjectsOfDigest(organizationId: string, digest: string): Promise<TraceSubjectRow[]> {
    return this.tenant(organizationId, async (tx) => {
      const confirmed = await tx
        .select({ id: loyaltyTransactions.id })
        .from(loyaltyTransactions)
        .innerJoin(blockchainTransactions, eq(blockchainTransactions.id, loyaltyTransactions.blockchainTransactionId))
        .where(and(eq(loyaltyTransactions.organizationId, organizationId), eq(blockchainTransactions.digest, digest)))
        .limit(MAX_MATCHES);
      const commands = await tx
        .select({ idempotencyKey: operations.idempotencyKey, payload: operations.payload })
        .from(operations)
        .where(and(eq(operations.tenantId, organizationId), eq(operations.suiTxDigest, digest)))
        .limit(MAX_MATCHES);
      const transactions = confirmed.map((row) => row.id);
      const copies: string[] = [];
      for (const command of commands) {
        const payload = (command.payload ?? {}) as Record<string, unknown>;
        const text = (key: string) => (typeof payload[key] === 'string' ? [payload[key] as string] : []);
        transactions.push(...text('loyaltyTransactionId'), ...text('reversalTransactionId'));
        if (command.idempotencyKey.startsWith(reversalMirrorKey('')))
          transactions.push(command.idempotencyKey.slice(reversalMirrorKey('').length));
        copies.push(...text('voucherOwnershipId'));
        if (Array.isArray(payload.voucherOwnershipIds))
          copies.push(...payload.voucherOwnershipIds.filter((id): id is string => typeof id === 'string'));
      }
      return this.subjects(tx, organizationId, transactions, copies);
    });
  }

  /** The business's own order number, on a transaction: several facts may share it. */
  async subjectsOfOrderReference(organizationId: string, reference: string): Promise<TraceSubjectRow[]> {
    return this.tenant(organizationId, async (tx) => {
      const rows = await tx
        .select({ id: loyaltyTransactions.id })
        .from(loyaltyTransactions)
        .where(
          and(
            eq(loyaltyTransactions.organizationId, organizationId),
            eq(loyaltyTransactions.receiptReference, reference),
          ),
        )
        .orderBy(desc(loyaltyTransactions.createdAt), desc(loyaltyTransactions.id))
        .limit(MAX_MATCHES);
      return this.subjects(
        tx,
        organizationId,
        rows.map((row) => row.id),
        [],
      );
    });
  }

  async transaction(organizationId: string, id: string): Promise<TraceTransactionRow | null> {
    return this.tenant(organizationId, async (tx) => {
      const [row] = await tx
        .select({
          id: loyaltyTransactions.id,
          organizationEndUserId: loyaltyTransactions.organizationEndUserId,
          transactionType: loyaltyTransactions.transactionType,
          pointsAmount: loyaltyTransactions.pointsAmount,
          status: loyaltyTransactions.status,
          receiptReference: loyaltyTransactions.receiptReference,
          createdAt: loyaltyTransactions.createdAt,
          digest: blockchainTransactions.digest,
          confirmedAt: blockchainTransactions.confirmedAt,
        })
        .from(loyaltyTransactions)
        .leftJoin(blockchainTransactions, eq(blockchainTransactions.id, loyaltyTransactions.blockchainTransactionId))
        .where(and(eq(loyaltyTransactions.organizationId, organizationId), eq(loyaltyTransactions.id, id)));
      if (!row) return null;
      const mirror = row.transactionType === 'REVERSAL' ? await mirrorOf(tx, organizationId, row.id) : null;
      return { ...row, mirror };
    });
  }

  async voucherCopy(organizationId: string, id: string): Promise<TraceVoucherCopyRow | null> {
    return this.tenant(organizationId, async (tx) => {
      const [row] = await tx
        .select({
          id: voucherOwnerships.id,
          voucherId: voucherOwnerships.voucherId,
          voucherTitle: vouchers.title,
          serialCode: voucherOwnerships.serialCode,
          status: voucherOwnerships.status,
          organizationEndUserId: voucherOwnerships.organizationEndUserId,
          claimedAt: voucherOwnerships.claimedAt,
          claimTransactionId: voucherOwnerships.loyaltyTransactionId,
        })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(and(eq(voucherOwnerships.id, id), eq(vouchers.organizationId, organizationId)));
      if (!row) return null;
      const [refund] = row.claimTransactionId
        ? await tx
            .select({ id: loyaltyTransactions.id })
            .from(loyaltyTransactions)
            .where(
              and(
                eq(loyaltyTransactions.organizationId, organizationId),
                eq(loyaltyTransactions.reversesTransactionId, row.claimTransactionId),
                eq(loyaltyTransactions.transactionType, 'REVERSAL'),
              ),
            )
            .limit(1)
        : [];
      return { ...row, refundTransactionId: refund?.id ?? null };
    });
  }

  /** Every audit row about these targets, oldest first. */
  async audits(organizationId: string, targets: Array<{ type: string; id: string }>): Promise<TraceAuditRow[]> {
    if (!targets.length) return [];
    return this.tenant(organizationId, async (tx) => {
      const rows = await tx
        .select({
          action: auditLog.action,
          targetType: auditLog.targetType,
          targetId: auditLog.targetId,
          actorType: auditLog.actorType,
          requestId: auditLog.requestId,
          changes: auditLog.changes,
          occurredAt: auditLog.occurredAt,
        })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.organizationId, organizationId),
            or(...targets.map((target) => and(eq(auditLog.targetType, target.type), eq(auditLog.targetId, target.id)))),
          ),
        )
        .orderBy(asc(auditLog.sequence));
      return rows.map(({ changes, ...row }) => {
        const eventId = (changes as Record<string, unknown> | null)?.eventId;
        return { ...row, eventId: typeof eventId === 'string' ? eventId : null };
      });
    });
  }

  async calls(organizationId: string, requestIds: string[]): Promise<TraceCallRow[]> {
    if (!requestIds.length) return [];
    return this.tenant(organizationId, (tx) =>
      tx
        .select({
          requestId: apiRequestLogs.requestId,
          method: apiRequestLogs.method,
          path: apiRequestLogs.path,
          statusCode: apiRequestLogs.statusCode,
          latencyMs: apiRequestLogs.latencyMs,
          credentialId: apiRequestLogs.credentialId,
          credentialName: apiCredentials.name,
          credentialKeyPrefix: apiCredentials.keyPrefix,
          createdAt: apiRequestLogs.createdAt,
        })
        .from(apiRequestLogs)
        .innerJoin(apiCredentials, eq(apiCredentials.id, apiRequestLogs.credentialId))
        .where(and(eq(apiRequestLogs.organizationId, organizationId), inArray(apiRequestLogs.requestId, requestIds))),
    );
  }

  /** Every delivery of these events, oldest first. */
  async deliveries(organizationId: string, eventIds: string[]): Promise<TraceDeliveryRow[]> {
    if (!eventIds.length) return [];
    return this.tenant(organizationId, (tx) =>
      tx
        .select({
          id: webhookDeliveries.id,
          endpointId: webhookDeliveries.endpointId,
          eventType: organizationEvents.type,
          status: webhookDeliveries.status,
          attemptCount: webhookDeliveries.attemptCount,
          lastResponseStatus: webhookDeliveries.lastResponseStatus,
          createdAt: webhookDeliveries.createdAt,
        })
        .from(webhookDeliveries)
        .innerJoin(organizationEvents, eq(organizationEvents.id, webhookDeliveries.eventId))
        .where(and(eq(webhookDeliveries.organizationId, organizationId), inArray(webhookDeliveries.eventId, eventIds)))
        .orderBy(asc(organizationEvents.sequence), asc(webhookDeliveries.createdAt)),
    );
  }

  /**
   * The organization's facts among these ids. A transaction that paid for a voucher copy, or
   * refunded one, is traced as the copy: the copy is what the member holds. Newest first.
   */
  private async subjects(
    tx: DrizzleDb,
    organizationId: string,
    transactionIds: string[],
    copyIds: string[],
  ): Promise<TraceSubjectRow[]> {
    const found: Array<TraceSubjectRow & { at: Date }> = [];
    const uniqueTransactions = [...new Set(transactionIds)].filter(isUuid);
    if (uniqueTransactions.length) {
      const transactions = await tx
        .select({
          id: loyaltyTransactions.id,
          createdAt: loyaltyTransactions.createdAt,
          reverses: loyaltyTransactions.reversesTransactionId,
          type: loyaltyTransactions.transactionType,
        })
        .from(loyaltyTransactions)
        .where(
          and(
            eq(loyaltyTransactions.organizationId, organizationId),
            inArray(loyaltyTransactions.id, uniqueTransactions),
          ),
        );
      for (const transaction of transactions) {
        const paidFor = transaction.type === 'REVERSAL' ? transaction.reverses : transaction.id;
        const [copy] = paidFor
          ? await tx
              .select({ id: voucherOwnerships.id })
              .from(voucherOwnerships)
              .where(eq(voucherOwnerships.loyaltyTransactionId, paidFor))
              .limit(1)
          : [];
        if (copy) copyIds = [...copyIds, copy.id];
        else found.push({ type: 'transaction', id: transaction.id, at: transaction.createdAt });
      }
    }
    const uniqueCopies = [...new Set(copyIds)].filter(isUuid);
    if (uniqueCopies.length) {
      const copies = await tx
        .select({ id: voucherOwnerships.id, voucherId: voucherOwnerships.voucherId, at: voucherOwnerships.claimedAt })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(and(eq(vouchers.organizationId, organizationId), inArray(voucherOwnerships.id, uniqueCopies)));
      for (const copy of copies) found.push({ type: 'voucherCopy', ...copy });
    }
    return found
      .sort((a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : -1))
      .slice(0, MAX_MATCHES)
      .map((match): TraceSubjectRow =>
        match.type === 'transaction'
          ? { type: 'transaction', id: match.id }
          : { type: 'voucherCopy', id: match.id, voucherId: match.voucherId },
      );
  }
}

async function mirrorOf(tx: DrizzleDb, organizationId: string, reversalId: string) {
  const [mirror] = await tx
    .select({ status: operations.status, suiTxDigest: operations.suiTxDigest, updatedAt: operations.updatedAt })
    .from(operations)
    .where(and(eq(operations.tenantId, organizationId), eq(operations.idempotencyKey, reversalMirrorKey(reversalId))));
  return mirror ?? null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID.test(value);
}
