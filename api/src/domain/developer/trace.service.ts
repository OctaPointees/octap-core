import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  REQUEST_LOG_RETENTION_DAYS,
  TRACE_KEY_MAX_LENGTH,
  type LedgerRecord,
  type Trace,
  type TraceChoice,
  type TraceDelivery,
  type TraceKeyKind,
  type TraceRequest,
  type TraceRequestAbsent,
  type TraceResult,
  type TraceSealedAbsent,
  type TraceSealedIn,
  type TraceMoment,
  type TraceStep,
  type TraceSubject,
  type TraceWrite,
  type TransactionFailureCode,
} from '@octap/contracts';
import { formatOf } from '#domain/audit/evidence-builder.service.js';
import {
  ledgerRecordOfCommand,
  ledgerRecordOfTransaction,
  timelineOf,
  type CommandProgress,
} from '#domain/credits/ledger-record.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { recordPlatformRead } from '#infra/db/repositories/audit.repository.js';
import { ConsoleAccessError, ConsoleNotFoundError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { LedgerRecordsRepository } from '#infra/db/repositories/ledger-records.repository.js';
import {
  TraceRepository,
  type TraceAuditRow,
  type TraceCallRow,
  type TraceCredentialRow,
  type TraceMcpCallRow,
  type TraceIds,
  type TracePeriodRow,
  type TraceSubjectRow,
  type TraceTransactionRow,
} from '#infra/db/repositories/trace.repository.js';

const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Lookup = (organizationId: string, key: string) => Promise<TraceSubjectRow[]>;

/**
 * The audit rows that say a voucher copy was asked for, in the call that asked: a claim or an API
 * grant, a give from the console, a reissue. The copy's own events come later, from the worker or
 * the chain, with no call of their own.
 */
const ISSUE_ACCEPTED = ['voucher.claim.accepted', 'voucher.grant.accepted', 'voucher.given', 'voucher.reissued'];
const USE_ACCEPTED = 'voucher.use.accepted';

/**
 * When a write was first confirmed on the chain: the time sealed evidence files it under
 * (`EvidenceRepository`), and from which format on a period holds it. A points transaction with a
 * chain transaction of its own is in every period (`v1`); a voucher command only in a period sealed
 * as `v2`.
 */
interface SealAt {
  at: Date;
  from: 'v1' | 'v2';
}

/** A write in the making: its step and record, the audit row of the call that asked for it, and its seal time. */
interface Step {
  step: TraceStep;
  record: LedgerRecord | null;
  failureCode: TransactionFailureCode | null;
  timeline: TraceMoment[];
  audit: TraceAuditRow | undefined;
  sealAt: SealAt | null;
}

/**
 * Trace by one key (T-C4): one business fact followed from the API call that made it to the chain
 * and to its webhooks, for the organization's Owner and Business Developers.
 *
 * The key may be a request id, a transaction id, a voucher copy id, a serial, a Sui digest or the
 * business's order reference; the first kind that matches wins. Several matches (an order
 * reference shared by two transactions) are listed for the caller to choose from, never guessed.
 *
 * Each write's call comes from the audit row written when it was accepted (`requestId`, actor), so
 * a write the request log no longer holds, or that no API call made, says why instead of showing
 * nothing. Webhooks are found by what each event is about, whoever recorded it.
 * Reads only the caller's organization: another organization's key gets the same `NOT_FOUND` as a
 * key nobody has, so the answer never tells that a key exists elsewhere.
 */
@Injectable()
export class TraceService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly repo: TraceRepository,
    private readonly ledger: LedgerRecordsRepository,
  ) {}

  async trace(userId: string, organizationId: string, input: Record<string, unknown>): Promise<TraceResult> {
    const key = traceKey(input);
    await this.access(userId, organizationId);
    return this.find(organizationId, key);
  }

  /**
   * The same trace for a System Admin looking into any organization (disputes, suspension, closure),
   * whatever its status. View only; the read is recorded in the organization's audit log.
   */
  async platformTrace(userId: string, organizationId: string, input: Record<string, unknown>): Promise<TraceResult> {
    const key = traceKey(input);
    try {
      await this.organizations.withPlatformAdmin(userId, organizationId, (tx) =>
        recordPlatformRead(tx as unknown as DrizzleDb, organizationId, 'platform.trace.read', { key }),
      );
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin access is required');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Organization not found');
      throw error;
    }
    return this.find(organizationId, key);
  }

  private async find(organizationId: string, key: string): Promise<TraceResult> {
    const match = await this.match(organizationId, key);
    if (!match) return { status: 'NOT_FOUND', key };
    const { matchedAs, subjects } = match;
    if (subjects.length > 1) {
      const choices = await Promise.all(subjects.map((subject) => this.choice(organizationId, subject)));
      return { status: 'CHOOSE', key, matchedAs, choices: choices.filter((c): c is TraceChoice => c !== null) };
    }
    const trace = await this.build(organizationId, subjects[0]);
    return trace ? { status: 'FOUND', key, matchedAs, trace } : { status: 'NOT_FOUND', key };
  }

  /**
   * The writes of one transaction or voucher copy of the organization, as Trace builds them, for a
   * caller that already checked who may see them (a member's own dispute). Null when it isn't there.
   */
  async writesOf(
    organizationId: string,
    subject: { transactionId: string } | { voucherOwnershipId: string },
  ): Promise<TraceWrite[] | null> {
    const trace = await this.build(
      organizationId,
      'transactionId' in subject
        ? { type: 'transaction', id: subject.transactionId }
        : // The copy is read by its id; its voucher comes back with it.
          { type: 'voucherCopy', id: subject.voucherOwnershipId, voucherId: '' },
    );
    return trace?.ledger ?? null;
  }

  private async match(organizationId: string, key: string) {
    const lookups: Array<[TraceKeyKind, Lookup]> = UUID.test(key)
      ? [
          ['requestId', (org, k) => this.repo.subjectsOfRequest(org, k)],
          ['transactionId', (org, k) => this.repo.subjectsOfTransactionId(org, k)],
          ['voucherCopyId', (org, k) => this.repo.subjectsOfVoucherCopyId(org, k)],
          // A store may number its orders with UUIDs.
          ['orderReference', (org, k) => this.repo.subjectsOfOrderReference(org, k)],
        ]
      : [
          ['serial', (org, k) => this.repo.subjectsOfSerial(org, k)],
          ['digest', (org, k) => this.repo.subjectsOfDigest(org, k)],
          ['orderReference', (org, k) => this.repo.subjectsOfOrderReference(org, k)],
        ];
    for (const [matchedAs, lookup] of lookups) {
      const subjects = await lookup(organizationId, key);
      if (subjects.length) return { matchedAs, subjects };
    }
    return null;
  }

  private async choice(organizationId: string, subject: TraceSubjectRow): Promise<TraceChoice | null> {
    if (subject.type === 'transaction') {
      const row = await this.repo.transaction(organizationId, subject.id);
      return row && { subject, at: row.createdAt.toISOString(), summary: transactionSummary(row) };
    }
    const copy = await this.repo.voucherCopy(organizationId, subject.id);
    return copy && { subject, at: copy.claimedAt.toISOString(), summary: `${copy.voucherTitle} · ${copy.serialCode}` };
  }

  private async build(organizationId: string, subject: TraceSubject): Promise<Trace | null> {
    if (subject.type === 'transaction') {
      const row = await this.repo.transaction(organizationId, subject.id);
      if (!row) return null;
      const ids: TraceIds = { transactionIds: [row.id], copyIds: [] };
      const audits = await this.repo.audits(organizationId, ids);
      const record = ledgerRecordOfTransaction(
        row,
        row.digest ? { digest: row.digest, confirmedAt: row.confirmedAt } : null,
        row.mirror,
        row.command,
      );
      const steps: Step[] = [
        {
          step: stepOfType(row.transactionType),
          record,
          failureCode: failureOf(row),
          timeline: timelineOf({ transaction: row, command: row.command, record }),
          audit: audits[0],
          sealAt: sealAtOf(row),
        },
      ];
      return {
        subject,
        transaction: {
          id: row.id,
          organizationEndUserId: row.organizationEndUserId,
          transactionType: row.transactionType,
          pointsAmount: row.pointsAmount,
          status: row.status,
          receiptReference: row.receiptReference,
          createdAt: row.createdAt.toISOString(),
        },
        voucherCopy: null,
        ...(await this.finish(organizationId, steps, ids)),
      };
    }

    const copy = await this.repo.voucherCopy(organizationId, subject.id);
    if (!copy) return null;
    const ledger = await this.ledger.voucherOwnership(organizationId, copy.organizationEndUserId, copy.id);
    const ids: TraceIds = {
      transactionIds: [copy.claimTransactionId, copy.refundTransactionId].filter((id): id is string => id !== null),
      copyIds: [copy.id],
    };
    const audits = await this.repo.audits(organizationId, ids);
    const onCopy = (actions: string[]) =>
      audits.filter((audit) => audit.copyId === copy.id && actions.includes(audit.action));
    const onTransaction = (id: string | null) => audits.find((audit) => id !== null && audit.transactionId === id);
    const issued = onCopy(ISSUE_ACCEPTED)[0];

    const chain = (row: { digest: string | null; confirmedAt: Date | null }) =>
      row.digest ? { digest: row.digest, confirmedAt: row.confirmedAt } : null;
    const claimRecord = ledger?.claim
      ? ledgerRecordOfTransaction(ledger.claim, chain(ledger.claim), null, ledger.claim.command)
      : null;
    const grantRecord = ledger?.grant ? ledgerRecordOfCommand(ledger.grant) : null;
    const steps: Step[] = [
      copy.claimTransactionId
        ? {
            step: 'claim',
            record: claimRecord,
            failureCode: ledger?.claim ? failureOf(ledger.claim) : null,
            timeline: ledger?.claim
              ? timelineOf({ transaction: ledger.claim, command: ledger.claim.command, record: claimRecord })
              : [],
            audit: issued,
            sealAt: ledger?.claim ? sealAtOf(ledger.claim) : null,
          }
        : {
            step: 'grant',
            record: grantRecord,
            failureCode: null,
            timeline: ledger?.grant ? timelineOf({ command: ledger.grant, record: grantRecord }) : [],
            audit: issued,
            sealAt: ledger?.grant ? commandSealAt(ledger.grant) : null,
          },
    ];
    // The latest use asked for: an earlier attempt may have been replaced.
    if (ledger?.use) {
      const useRecord = ledgerRecordOfCommand(ledger.use);
      steps.push({
        step: 'use',
        record: useRecord,
        failureCode: null,
        timeline: timelineOf({ command: ledger.use, record: useRecord }),
        audit: onCopy([USE_ACCEPTED]).at(-1),
        sealAt: commandSealAt(ledger.use),
      });
    }
    if (ledger?.refund) {
      const refundRecord = ledgerRecordOfTransaction(ledger.refund, chain(ledger.refund), ledger.refund.mirror);
      steps.push({
        step: 'refund',
        record: refundRecord,
        failureCode: null,
        timeline: timelineOf({ transaction: ledger.refund, command: ledger.refund.mirror, record: refundRecord }),
        audit: onTransaction(copy.refundTransactionId),
        sealAt: sealAtOf(ledger.refund),
      });
    }
    return {
      subject: { type: 'voucherCopy', id: copy.id, voucherId: copy.voucherId },
      transaction: null,
      voucherCopy: {
        id: copy.id,
        voucherId: copy.voucherId,
        voucherTitle: copy.voucherTitle,
        serialCode: copy.serialCode,
        status: copy.status,
        organizationEndUserId: copy.organizationEndUserId,
        claimedAt: copy.claimedAt.toISOString(),
      },
      ...(await this.finish(organizationId, steps, ids)),
    };
  }

  /** Each step's call (or why it has none), and every webhook delivery of an event about the subject. */
  private async finish(
    organizationId: string,
    steps: Step[],
    ids: TraceIds,
  ): Promise<Pick<Trace, 'ledger' | 'deliveries' | 'deliveriesAbsent'>> {
    const requestIds = steps
      .map(({ audit }) => (audit?.actorType === 'CREDENTIAL' ? audit.requestId : null))
      .filter((id): id is string => id !== null);
    const calls = new Map(
      (await this.repo.calls(organizationId, [...new Set(requestIds)])).map((call) => [call.requestId, call]),
    );
    // A call past the request log still names its key, from the audit row (kept for good).
    const now = Date.now();
    const expiredKeys = steps
      .map(({ audit }) => (expired(audit, calls, now) ? audit!.actorId : null))
      .filter((id): id is string => id !== null);
    const credentials = new Map(
      (await this.repo.credentials(organizationId, [...new Set(expiredKeys)])).map((key) => [key.id, key]),
    );
    // A team member's write: from the console, or through an AI app's MCP tool call in the same request.
    const byUser = steps.map(({ audit }) => audit).filter((audit) => audit?.actorType === 'USER' && audit.actorId);
    const userRequests = byUser.map((audit) => audit!.requestId).filter((id): id is string => id !== null);
    const people: People = {
      mcpCalls: new Map(
        (await this.repo.mcpCalls(organizationId, [...new Set(userRequests)])).map((row) => [row.requestId, row]),
      ),
      users: new Map(
        (await this.repo.users(organizationId, [...new Set(byUser.map((audit) => audit!.actorId!))])).map((user) => [
          user.id,
          user.label,
        ]),
      ),
    };
    // The sealed day of each write the sealer files, by the period boundaries it stored.
    const sealTimes = steps.map(({ sealAt }) => sealAt?.at.getTime()).filter((at): at is number => at !== undefined);
    const periods = sealTimes.length
      ? await this.repo.periods(organizationId, new Date(Math.min(...sealTimes)), new Date(Math.max(...sealTimes)))
      : [];
    const deliveries: TraceDelivery[] = (await this.repo.deliveries(organizationId, ids)).map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    }));
    return {
      ledger: steps.map((step) => ({ ...write(step, calls, credentials, people, now), ...sealed(step, periods) })),
      deliveries,
      deliveriesAbsent: deliveries.length ? null : 'NO_ENDPOINT',
    };
  }

  private async access(userId: string, organizationId: string): Promise<void> {
    try {
      await this.organizations.withAccess(userId, organizationId, false, async () => undefined);
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('You do not have permission for this organization or operation');
      throw error;
    }
  }
}

function traceKey(input: Record<string, unknown>): string {
  const unknown = Object.keys(input).filter((field) => field !== 'key');
  if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
  const key = typeof input.key === 'string' ? input.key.trim() : '';
  if (!key) throw new BadRequestException('key is required');
  if (key.length > TRACE_KEY_MAX_LENGTH)
    throw new BadRequestException(`key must be at most ${TRACE_KEY_MAX_LENGTH} characters`);
  return key;
}

function callOf(audit: TraceAuditRow | undefined, calls: Map<string, TraceCallRow>) {
  return audit?.actorType === 'CREDENTIAL' && audit.requestId ? calls.get(audit.requestId) : undefined;
}

/** An API key's call the request log no longer holds: older than its retention. */
function expired(audit: TraceAuditRow | undefined, calls: Map<string, TraceCallRow>, now: number): boolean {
  return (
    !callOf(audit, calls) &&
    audit?.actorType === 'CREDENTIAL' &&
    !!audit.requestId &&
    audit.occurredAt.getTime() < now - REQUEST_LOG_RETENTION_DAYS * DAY_MS
  );
}

/**
 * A points transaction's seal time: its chain transaction's. A reversal mirrored on the chain is
 * linked to one once its mirror lands (OCT-50); until then it is not sealed.
 */
function sealAtOf(row: { digest: string | null; confirmedAt: Date | null }): SealAt | null {
  return row.digest && row.confirmedAt ? { at: row.confirmedAt, from: 'v1' } : null;
}

/** A command's seal time: its first confirmation, once the chain executed it. */
function commandSealAt(command: CommandProgress): SealAt | null {
  return command.status === 'SUBMITTED' && command.suiTxDigest && command.confirmedAt
    ? { at: command.confirmedAt, from: 'v2' }
    : null;
}

/** The sealed day a write belongs to, or why it has none. */
function sealed(
  { step, record, sealAt }: Step,
  periods: TracePeriodRow[],
): { sealedIn: TraceSealedIn | null; sealedAbsent: TraceSealedAbsent | null } {
  if (record && record.status !== 'CONFIRMED') return { sealedIn: null, sealedAbsent: 'NOT_CONFIRMED' };
  // No record: a voucher command not queued yet is sealed once confirmed. A points transaction with
  // none never goes to the chain (a 0-point earn, an expiry, a reversal of what never landed).
  if (!record)
    return { sealedIn: null, sealedAbsent: step === 'grant' || step === 'use' ? 'NOT_CONFIRMED' : 'NOT_IN_LEDGER' };
  if (!sealAt) return { sealedIn: null, sealedAbsent: 'NOT_IN_LEDGER' };
  const at = sealAt.at.getTime();
  const period = periods.find((p) => p.periodStart.getTime() <= at && at < p.periodEnd.getTime());
  if (!period) return { sealedIn: null, sealedAbsent: 'NOT_SEALED_YET' };
  // A day sealed before vouchers were holds none of its voucher commands.
  if (sealAt.from === 'v2' && formatOf(period) === 'v1') return { sealedIn: null, sealedAbsent: 'NOT_IN_LEDGER' };
  return {
    sealedIn: {
      periodId: period.id,
      periodStart: period.periodStart.toISOString(),
      periodEnd: period.periodEnd.toISOString(),
      status: period.status,
    },
    sealedAbsent: null,
  };
}

type CalledWrite = Omit<TraceWrite, 'sealedIn' | 'sealedAbsent'>;

interface People {
  /** By request id: the requests an MCP tool call made. */
  mcpCalls: Map<string, TraceMcpCallRow>;
  /** By user id: the label of each team member still there. */
  users: Map<string, string>;
}

function write(
  { step, record, failureCode, timeline, audit }: Step,
  calls: Map<string, TraceCallRow>,
  credentials: Map<string, TraceCredentialRow>,
  people: People,
  now: number,
): CalledWrite {
  const call = callOf(audit, calls);
  const nobody = { actor: null, via: null };
  const at = { step, timeline, record, failureCode };
  if (call) return { ...at, request: toRequest(call), requestAbsent: null, expiredRequest: null, ...nobody };
  if (expired(audit, calls, now)) {
    const key = audit!.actorId ? credentials.get(audit!.actorId) : undefined;
    return {
      ...at,
      request: null,
      requestAbsent: 'EXPIRED',
      expiredRequest: key
        ? {
            requestId: audit!.requestId!,
            credential: { id: key.id, name: key.name, keyPrefix: key.keyPrefix },
            occurredAt: audit!.occurredAt.toISOString(),
          }
        : null,
      ...nobody,
    };
  }
  // A team member's write: the AI app, its tool and the person when an MCP tool call made it.
  if (audit?.actorType === 'USER' && audit.actorId) {
    const user = { id: audit.actorId, label: people.users.get(audit.actorId) ?? null };
    const mcp = audit.requestId ? people.mcpCalls.get(audit.requestId) : undefined;
    const base = { ...at, request: null, expiredRequest: null };
    return mcp
      ? { ...base, requestAbsent: 'MCP', actor: null, via: { clientName: mcp.clientName, tool: mcp.tool, user } }
      : { ...base, requestAbsent: 'CONSOLE', actor: user, via: null };
  }
  return { ...at, request: null, requestAbsent: whyNoCall(audit), expiredRequest: null, ...nobody };
}

/** Why a write that isn't a key's expired call has none to show. */
function whyNoCall(audit: TraceAuditRow | undefined): TraceRequestAbsent {
  if (!audit) return 'NOT_LOGGED';
  if (audit.actorType === 'USER') return 'CONSOLE';
  if (audit.actorType === 'MEMBER') return 'PORTAL';
  if (audit.actorType === 'SYSTEM') return 'WORKER';
  return 'NOT_LOGGED';
}

function toRequest(call: TraceCallRow): TraceRequest {
  return {
    requestId: call.requestId,
    method: call.method,
    path: call.path,
    statusCode: call.statusCode,
    latencyMs: call.latencyMs,
    credential: { id: call.credentialId, name: call.credentialName, keyPrefix: call.credentialKeyPrefix },
    createdAt: call.createdAt.toISOString(),
  };
}

/** Why a failed transaction failed; null for any other. */
function failureOf(row: { status: string; failureCode: TransactionFailureCode | null }): TransactionFailureCode | null {
  return row.status === 'FAILED' ? row.failureCode : null;
}

function stepOfType(type: TraceTransactionRow['transactionType']): TraceStep {
  return type.toLowerCase() as TraceStep;
}

function transactionSummary(row: TraceTransactionRow): string {
  const type = row.transactionType.charAt(0) + row.transactionType.slice(1).toLowerCase();
  return `${type} of ${row.pointsAmount.toLocaleString('en-US')} points`;
}
