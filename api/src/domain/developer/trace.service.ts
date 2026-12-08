import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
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
  type TraceStep,
  type TraceSubject,
  type TraceWrite,
} from '@octap/contracts';
import { ledgerRecordOfCommand, ledgerRecordOfTransaction } from '#domain/credits/ledger-record.js';
import {
  ConsoleAccessError,
  ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';
import { LedgerRecordsRepository } from '#infra/db/repositories/ledger-records.repository.js';
import {
  TraceRepository,
  type TraceAuditRow,
  type TraceCallRow,
  type TraceSubjectRow,
  type TraceTransactionRow,
} from '#infra/db/repositories/trace.repository.js';

const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Lookup = (organizationId: string, key: string) => Promise<TraceSubjectRow[]>;

/** A write in the making: its step and record, and the audit row of the call that asked for it. */
interface Step {
  step: TraceStep;
  record: LedgerRecord | null;
  audit: TraceAuditRow | undefined;
}

/**
 * Trace by one key (T-C4): one business fact followed from the API call that made it to the chain
 * and to its webhooks, for the organization's Owner and Business Developers.
 *
 * The key may be a request id, a transaction id, a voucher copy id, a serial, a Sui digest or the
 * business's order reference; the first kind that matches wins. Several matches (an order
 * reference shared by two transactions) are listed for the caller to choose from, never guessed.
 *
 * Each write's call comes from the audit row its event left (`requestId`, actor), so a write the
 * request log no longer holds, or that no API call made, says why instead of showing nothing.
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
    const unknown = Object.keys(input).filter((field) => field !== 'key');
    if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
    const key = typeof input.key === 'string' ? input.key.trim() : '';
    if (!key) throw new BadRequestException('key is required');
    if (key.length > TRACE_KEY_MAX_LENGTH)
      throw new BadRequestException(`key must be at most ${TRACE_KEY_MAX_LENGTH} characters`);
    await this.access(userId, organizationId);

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

  private async match(organizationId: string, key: string) {
    const lookups: Array<[TraceKeyKind, Lookup]> = UUID.test(key)
      ? [
          ['requestId', (org, k) => this.repo.subjectsOfRequest(org, k)],
          ['transactionId', (org, k) => this.repo.subjectsOfTransactionId(org, k)],
          ['voucherCopyId', (org, k) => this.repo.subjectsOfVoucherCopyId(org, k)],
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
      const audits = await this.repo.audits(organizationId, [{ type: 'loyalty_transaction', id: row.id }]);
      const record = ledgerRecordOfTransaction(
        row,
        row.digest ? { digest: row.digest, confirmedAt: row.confirmedAt } : null,
        row.mirror,
      );
      const steps: Step[] = [{ step: stepOfType(row.transactionType), record, audit: audits[0] }];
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
        ...(await this.finish(organizationId, steps, audits)),
      };
    }

    const copy = await this.repo.voucherCopy(organizationId, subject.id);
    if (!copy) return null;
    const ledger = await this.ledger.voucherOwnership(organizationId, copy.organizationEndUserId, copy.id);
    const targets = [{ type: 'voucher_ownership', id: copy.id }];
    if (copy.claimTransactionId) targets.push({ type: 'loyalty_transaction', id: copy.claimTransactionId });
    if (copy.refundTransactionId) targets.push({ type: 'loyalty_transaction', id: copy.refundTransactionId });
    const audits = await this.repo.audits(organizationId, targets);
    const onCopy = (action: string) =>
      audits.filter((audit) => audit.targetType === 'voucher_ownership' && audit.action === action);
    const onTransaction = (id: string | null) =>
      audits.find((audit) => audit.targetType === 'loyalty_transaction' && audit.targetId === id);

    const chain = (row: { digest: string | null; confirmedAt: Date | null }) =>
      row.digest ? { digest: row.digest, confirmedAt: row.confirmedAt } : null;
    const steps: Step[] = [
      copy.claimTransactionId
        ? {
            step: 'claim',
            record: ledger?.claim ? ledgerRecordOfTransaction(ledger.claim, chain(ledger.claim), null) : null,
            audit: onCopy('voucher.granted')[0] ?? onTransaction(copy.claimTransactionId),
          }
        : {
            step: 'grant',
            record: ledger?.grant ? ledgerRecordOfCommand(ledger.grant) : null,
            audit: onCopy('voucher.granted')[0],
          },
    ];
    if (ledger?.use)
      steps.push({ step: 'use', record: ledgerRecordOfCommand(ledger.use), audit: onCopy('voucher.redeemed').at(-1) });
    if (ledger?.refund)
      steps.push({
        step: 'refund',
        record: ledgerRecordOfTransaction(ledger.refund, chain(ledger.refund), ledger.refund.mirror),
        audit: onTransaction(copy.refundTransactionId),
      });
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
      ...(await this.finish(organizationId, steps, audits)),
    };
  }

  /** Each step's call (or why it has none), and every webhook delivery of the subject's events. */
  private async finish(
    organizationId: string,
    steps: Step[],
    audits: TraceAuditRow[],
  ): Promise<Pick<Trace, 'ledger' | 'deliveries' | 'deliveriesAbsent'>> {
    const requestIds = steps
      .map(({ audit }) => (audit?.actorType === 'CREDENTIAL' ? audit.requestId : null))
      .filter((id): id is string => id !== null);
    const calls = new Map(
      (await this.repo.calls(organizationId, [...new Set(requestIds)])).map((call) => [call.requestId, call]),
    );
    const eventIds = [...new Set(audits.map((audit) => audit.eventId).filter((id): id is string => id !== null))];
    const deliveries: TraceDelivery[] = (await this.repo.deliveries(organizationId, eventIds)).map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    }));
    return {
      ledger: steps.map((step) => write(step, calls)),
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

function write({ step, record, audit }: Step, calls: Map<string, TraceCallRow>, now = Date.now()): TraceWrite {
  const call = audit?.actorType === 'CREDENTIAL' && audit.requestId ? calls.get(audit.requestId) : undefined;
  if (call) return { step, record, request: toRequest(call), requestAbsent: null };
  return { step, record, request: null, requestAbsent: whyNoCall(audit, now) };
}

function whyNoCall(audit: TraceAuditRow | undefined, now: number): TraceRequestAbsent {
  if (!audit) return 'NOT_LOGGED';
  if (audit.actorType === 'USER') return 'CONSOLE';
  if (audit.actorType === 'MEMBER') return 'PORTAL';
  if (audit.actorType === 'SYSTEM') return 'WORKER';
  if (audit.requestId && audit.occurredAt.getTime() < now - REQUEST_LOG_RETENTION_DAYS * DAY_MS) return 'EXPIRED';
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

function stepOfType(type: TraceTransactionRow['transactionType']): TraceStep {
  return type.toLowerCase() as TraceStep;
}

function transactionSummary(row: TraceTransactionRow): string {
  const type = row.transactionType.charAt(0) + row.transactionType.slice(1).toLowerCase();
  return `${type} of ${row.pointsAmount.toLocaleString('en-US')} points`;
}
