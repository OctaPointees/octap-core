import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, lte, or, sql, type SQL } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { asOwnRole, withTenant } from '../rls.js';
import { auditLog } from '../schema/audit.schema.js';
import { blockchainTransactions, loyaltyTransactions } from '../schema/credits.schema.js';
import { evidencePeriods } from '../schema/evidence.schema.js';
import { organizationEvents } from '../schema/events.schema.js';
import { operations } from '../schema/operations.schema.js';
import { apiCredentials } from '../schema/organizations.schema.js';
import { systemUsers } from '../schema/auth.schema.js';
import { apiRequestLogs } from '../schema/request-logs.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { webhookDeliveries } from '../schema/webhooks.schema.js';
import { MCP_TOOL_CALL_ACTION } from './audit.repository.js';
import { teamLabel } from './team-label.js';
import { commandOfTransaction, commandProgressColumns, reversalMirrorKey } from './credits.repository.js';
import { VOUCHER_USE_COMMAND_TYPE } from './rewards.repository.js';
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
  /** When it last changed: for a FAILED one, when it ended. */
  updatedAt: Date;
  digest: string | null;
  confirmedAt: Date | null;
  /** Why it FAILED, when it did. */
  failureCode: (typeof loyaltyTransactions.$inferSelect)['failureCode'];
  /** A reversal's chain mirror. */
  mirror: CommandProgressRow | null;
  /** Its command: a reversal's mirror, or the command a pending earn or redemption waits in. */
  command: CommandProgressRow | null;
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

/** What a trace's facts are: transactions and voucher copies, by id. */
export interface TraceIds {
  transactionIds: string[];
  copyIds: string[];
}

/**
 * An audit row about a subject: what was done, by whom and in which call. `copyId` is the voucher
 * copy it is about, also for a console give, whose row is about the voucher and names the copy.
 */
export interface TraceAuditRow {
  action: string;
  transactionId: string | null;
  copyId: string | null;
  actorType: (typeof auditLog.$inferSelect)['actorType'];
  /** The API key for `CREDENTIAL`, the user for `USER`, the member for `MEMBER`; null for `SYSTEM`. */
  actorId: string | null;
  requestId: string | null;
  occurredAt: Date;
}

/** An API key as a trace names it, revoked or not. */
export interface TraceCredentialRow {
  id: string;
  name: string;
  keyPrefix: string;
}

/** The AI app and tool of a request an MCP tool call made, from its `mcp.tool_call_made` audit row. */
export interface TraceMcpCallRow {
  requestId: string;
  tool: string;
  clientName: string;
}

/** A team member as Trace names them: never by email (developers read Trace). */
export interface TraceUserRow {
  id: string;
  label: string;
}

/** An evidence period, as much as Trace names of it. */
export interface TracePeriodRow {
  id: string;
  periodStart: Date;
  periodEnd: Date;
  status: 'SEALING' | 'SEALED';
  /** Null on a period sealed as v1, before vouchers were sealed. */
  voucherHash: string | null;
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

/**
 * The webhook deliveries of every event about these transactions or copies, oldest first; null when
 * there are no ids. Exported so a test can read its plan.
 */
export function deliveriesQuery(tx: DrizzleDb, organizationId: string, ids: TraceIds) {
  const payload = (key: EventSubjectKey) => sql<string>`${organizationEvents.payload} ->> ${sql.raw(`'${key}'`)}`;
  const about: SQL[] = [];
  if (ids.transactionIds.length)
    about.push(
      inArray(payload('transactionId'), ids.transactionIds),
      inArray(payload('reversalTransactionId'), ids.transactionIds),
    );
  if (ids.copyIds.length) about.push(inArray(payload('voucherOwnershipId'), ids.copyIds));
  if (!about.length) return null;
  return tx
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
    .where(
      and(
        eq(webhookDeliveries.organizationId, organizationId),
        eq(organizationEvents.organizationId, organizationId),
        or(...about),
      ),
    )
    .orderBy(asc(organizationEvents.sequence), asc(webhookDeliveries.createdAt));
}

/** The payload keys an event names its subject by, each with its own index on `organization_events`. */
export const EVENT_SUBJECT_KEYS = ['transactionId', 'reversalTransactionId', 'voucherOwnershipId'] as const;
type EventSubjectKey = (typeof EVENT_SUBJECT_KEYS)[number];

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
        copies.push(...copiesOfCommand(payload));
      }
      return this.subjects(tx, organizationId, transactions, copies);
    });
  }

  /**
   * The business's own order number: on a transaction (`receiptReference`), and on a voucher use
   * (`orderReference`), which is not a transaction. An order paid partly with a voucher and earning
   * on the rest has both, so the caller chooses between them.
   */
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
      const uses = await tx
        .select({ payload: operations.payload })
        .from(operations)
        .where(
          and(
            eq(operations.tenantId, organizationId),
            eq(operations.commandType, VOUCHER_USE_COMMAND_TYPE),
            sql`${operations.payload} ->> 'orderReference' = ${reference}`,
          ),
        )
        .orderBy(desc(operations.createdAt))
        .limit(MAX_MATCHES);
      return this.subjects(
        tx,
        organizationId,
        rows.map((row) => row.id),
        uses.flatMap(({ payload }) => copiesOfCommand(payload)),
      );
    });
  }

  async transaction(organizationId: string, id: string): Promise<TraceTransactionRow | null> {
    return this.tenant(organizationId, async (tx) => {
      const [row] = await tx
        .select({
          id: loyaltyTransactions.id,
          organizationEndUserId: loyaltyTransactions.organizationCustomerId,
          transactionType: loyaltyTransactions.transactionType,
          pointsAmount: loyaltyTransactions.pointsAmount,
          status: loyaltyTransactions.status,
          receiptReference: loyaltyTransactions.receiptReference,
          createdAt: loyaltyTransactions.createdAt,
          updatedAt: loyaltyTransactions.updatedAt,
          digest: blockchainTransactions.digest,
          confirmedAt: blockchainTransactions.confirmedAt,
          failureCode: loyaltyTransactions.failureCode,
          command: commandProgressColumns,
        })
        .from(loyaltyTransactions)
        .leftJoin(blockchainTransactions, eq(blockchainTransactions.id, loyaltyTransactions.blockchainTransactionId))
        .leftJoin(operations, commandOfTransaction)
        .where(and(eq(loyaltyTransactions.organizationId, organizationId), eq(loyaltyTransactions.id, id)));
      if (!row) return null;
      return { ...row, mirror: row.transactionType === 'REVERSAL' ? row.command : null };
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
          organizationEndUserId: voucherOwnerships.organizationCustomerId,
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

  /** Every audit row about these transactions and voucher copies, oldest first. */
  async audits(organizationId: string, ids: TraceIds): Promise<TraceAuditRow[]> {
    const about: SQL[] = [];
    if (ids.transactionIds.length)
      about.push(and(eq(auditLog.targetType, 'loyalty_transaction'), inArray(auditLog.targetId, ids.transactionIds))!);
    if (ids.copyIds.length) {
      about.push(and(eq(auditLog.targetType, 'voucher_ownership'), inArray(auditLog.targetId, ids.copyIds))!);
      about.push(
        and(
          eq(auditLog.action, 'voucher.given'),
          inArray(sql<string>`${auditLog.changes} ->> 'voucherOwnershipId'`, ids.copyIds),
        )!,
      );
    }
    if (!about.length) return [];
    return this.tenant(organizationId, async (tx) => {
      const rows = await tx
        .select({
          action: auditLog.action,
          targetType: auditLog.targetType,
          targetId: auditLog.targetId,
          actorType: auditLog.actorType,
          actorId: auditLog.actorId,
          requestId: auditLog.requestId,
          changes: auditLog.changes,
          occurredAt: auditLog.occurredAt,
        })
        .from(auditLog)
        .where(and(eq(auditLog.organizationId, organizationId), or(...about)))
        .orderBy(asc(auditLog.sequence));
      return rows.map(({ targetType, targetId, changes, ...row }) => {
        const given = (changes as Record<string, unknown> | null)?.voucherOwnershipId;
        return {
          ...row,
          transactionId: targetType === 'loyalty_transaction' ? targetId : null,
          copyId:
            targetType === 'voucher_ownership'
              ? targetId
              : row.action === 'voucher.given' && typeof given === 'string'
                ? given
                : null,
        };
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

  /**
   * The organization's API keys by id, revoked ones included: a write past the request log still
   * names the key that made it, from its audit row.
   */
  async credentials(organizationId: string, ids: string[]): Promise<TraceCredentialRow[]> {
    if (!ids.length) return [];
    return this.tenant(organizationId, (tx) =>
      tx
        .select({ id: apiCredentials.id, name: apiCredentials.name, keyPrefix: apiCredentials.keyPrefix })
        .from(apiCredentials)
        .where(and(eq(apiCredentials.organizationId, organizationId), inArray(apiCredentials.id, ids))),
    );
  }

  /** The requests among `requestIds` an MCP tool call made: the tool and the AI app each names. */
  async mcpCalls(organizationId: string, requestIds: string[]): Promise<TraceMcpCallRow[]> {
    if (!requestIds.length) return [];
    return this.tenant(organizationId, async (tx) => {
      const rows = await tx
        .selectDistinctOn([auditLog.requestId], {
          requestId: auditLog.requestId,
          // `markMcpCall` always writes both.
          tool: sql<string>`${auditLog.changes} ->> 'tool'`,
          clientName: sql<string>`${auditLog.changes} ->> 'client'`,
        })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.organizationId, organizationId),
            eq(auditLog.action, MCP_TOOL_CALL_ACTION),
            inArray(auditLog.requestId, requestIds),
          ),
        )
        .orderBy(asc(auditLog.requestId), asc(auditLog.sequence));
      return rows.map((row) => ({ ...row, requestId: row.requestId! }));
    });
  }

  /**
   * Team members by id: their name, or "Team member" when they gave none (`teamLabel`, never an
   * email). A deleted account is left out. `system_users` has no tenant policy, so it is read as the connection's own role, ids from
   * this organization's audit rows only.
   */
  async users(organizationId: string, ids: string[]): Promise<TraceUserRow[]> {
    if (!ids.length) return [];
    return this.tenant(organizationId, async (tx) => {
      const rows = await asOwnRole(tx, (own) =>
        own
          .select({ id: systemUsers.id, fullName: systemUsers.fullName, email: systemUsers.email })
          .from(systemUsers)
          .where(inArray(systemUsers.id, ids)),
      );
      return rows.map((row) => ({ id: row.id, label: teamLabel(row) }));
    });
  }

  /**
   * The organization's evidence periods between `from` and `to`, both included: the ones a
   * confirmation time in that range falls in. Read through `evidence_periods_org_start_idx`.
   */
  async periods(organizationId: string, from: Date, to: Date): Promise<TracePeriodRow[]> {
    return this.tenant(organizationId, (tx) =>
      tx
        .select({
          id: evidencePeriods.id,
          periodStart: evidencePeriods.periodStart,
          periodEnd: evidencePeriods.periodEnd,
          status: evidencePeriods.status,
          voucherHash: evidencePeriods.voucherHash,
        })
        .from(evidencePeriods)
        .where(
          and(
            eq(evidencePeriods.organizationId, organizationId),
            lte(evidencePeriods.periodStart, to),
            gt(evidencePeriods.periodEnd, from),
          ),
        )
        .orderBy(asc(evidencePeriods.periodStart)),
    );
  }

  /**
   * Every webhook delivery of an event about these transactions or copies, oldest first. Found by
   * what each event's payload names, so an event a worker or the chain recorded counts too: those
   * leave no audit row. Each key is read through its own expression index on
   * `organization_events` (`events.schema.ts`), which the key must match as written there: a
   * literal, never a bound parameter.
   */
  async deliveries(organizationId: string, ids: TraceIds): Promise<TraceDeliveryRow[]> {
    if (!ids.transactionIds.length && !ids.copyIds.length) return [];
    return this.tenant(organizationId, async (tx) => (await deliveriesQuery(tx, organizationId, ids)) ?? []);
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
      const paidFor = (transaction: (typeof transactions)[number]) =>
        transaction.type === 'REVERSAL' ? transaction.reverses : transaction.id;
      const payments = transactions.map(paidFor).filter((id): id is string => id !== null);
      const copyOf = new Map(
        payments.length
          ? (
              await tx
                .select({ id: voucherOwnerships.id, paidBy: voucherOwnerships.loyaltyTransactionId })
                .from(voucherOwnerships)
                .where(inArray(voucherOwnerships.loyaltyTransactionId, payments))
            ).map((copy) => [copy.paidBy, copy.id])
          : [],
      );
      for (const transaction of transactions) {
        const copy = copyOf.get(paidFor(transaction));
        if (copy) copyIds = [...copyIds, copy];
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

/** The voucher copies a command acts on: one, or several for a use of several vouchers. */
function copiesOfCommand(payload: unknown): string[] {
  const fields = (payload ?? {}) as Record<string, unknown>;
  const one = typeof fields.voucherOwnershipId === 'string' ? [fields.voucherOwnershipId] : [];
  const many = Array.isArray(fields.voucherOwnershipIds)
    ? fields.voucherOwnershipIds.filter((id): id is string => typeof id === 'string')
    : [];
  return [...one, ...many];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID.test(value);
}
