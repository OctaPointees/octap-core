import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  DISPUTE_KINDS,
  DISPUTE_POINTS_ON_THE_WAY,
  DISPUTE_REJECT_REASONS,
  DISPUTE_REJECT_REASONS_BY_KIND,
  DISPUTE_REJECT_REASONS_SHOWN,
  MEMBER_DISPUTE_NOTE_MAX_LENGTH,
  type ConsoleDispute,
  type ConsoleDisputesResponse,
  type DisputeKind,
  type DisputeStatus,
  type MemberDisputeChannel,
  type MemberDisputeEvidence,
  type MemberPortalDispute,
  type MemberPortalDisputesResponse,
  type TraceWrite,
} from '@octap/contracts';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { recordPlatformRead } from '#infra/db/repositories/audit.repository.js';
import { ConsoleAccessError, ConsoleNotFoundError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import {
  closeDispute,
  DisputeFileError,
  DisputesRepository,
  type DisputeContext,
  type DisputeFiling,
  type DisputeRow,
} from '#infra/db/repositories/disputes.repository.js';
import { EarnService } from '../credits/earn.service.js';
import { TraceService } from '../developer/trace.service.js';
import { ORDER_ALREADY_EARNED } from '../credits/order-earn-error.js';
import { ReversalService } from '../credits/reversal.service.js';
import { readNote, readReason } from '../reasons/reason-input.js';
import { RewardsService } from '../rewards/rewards.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Vietnam's offset: a purchase date is the shop's calendar day. */
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const IDEMPOTENCY_KEY = /^[a-zA-Z0-9:_-]{1,100}$/;

/** What the reissued voucher says it is for, shown with it like any reissue's reason. */
const REISSUE_REASON: Record<'VOUCHER_BROKEN' | 'NOT_ME', string> = {
  VOUCHER_BROKEN: "The voucher didn't work (member's dispute)",
  NOT_ME: "Used by someone else (member's dispute)",
};

/** A 409 told apart by its `code`. */
const conflictCode = (code: string, message: string) =>
  new ConflictException({ statusCode: 409, error: 'Conflict', code, message });
/** A 409 the portal tells apart by `code` (`DISPUTE_` + the problem). */
const conflict = (code: string, message: string) => conflictCode(`DISPUTE_${code}`, message);

const FILE_PROBLEM: Record<DisputeFileError['problem'], () => Error> = {
  NOT_MEMBER: () => new NotFoundException('Membership not found'),
  NO_SUBJECT: () => new NotFoundException('That transaction or voucher is not yours here'),
  NOT_DISPUTABLE: () =>
    conflict('NOT_DISPUTABLE', 'Only a confirmed spend or voucher claim, or a used voucher, can be disputed'),
  ALREADY_RETURNED: () => conflict('ALREADY_RETURNED', 'This was already given back'),
  ALREADY_CREDITED: () => conflict('ALREADY_CREDITED', 'This order already earned points'),
  ALREADY_OPEN: () => conflict('ALREADY_OPEN', 'A dispute about this is already open'),
  LIMIT: () => conflict('LIMIT', 'You have 5 open disputes at this shop: wait for an answer first'),
  SHOP_NOT_ACTIVE: () => conflict('SHOP_NOT_ACTIVE', 'This shop is paused or closed, so it can’t answer a dispute'),
};

const iso = (value: Date | null) => (value ? value.toISOString() : null);

function toMember(row: DisputeRow): MemberPortalDispute {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    transactionId: row.transactionId,
    voucherOwnershipId: row.voucherOwnershipId,
    orderReference: row.orderReference,
    purchasedOn: row.purchasedOn,
    purchaseAmount: row.purchaseAmount,
    note: row.note,
    resolution: row.resolution,
    rejectReason:
      row.rejectReason && (DISPUTE_REJECT_REASONS_SHOWN as readonly string[]).includes(row.rejectReason)
        ? row.rejectReason
        : null,
    createdAt: row.createdAt.toISOString(),
    closedAt: iso(row.closedAt),
  };
}

function toConsole(row: DisputeRow, memberName: string | null, context?: DisputeContext): ConsoleDispute {
  const { transaction, voucher, orderEarn } = context ?? {};
  return {
    ...toMember(row),
    organizationEndUserId: row.organizationCustomerId,
    memberName,
    rejectReason: row.rejectReason,
    rejectNote: row.rejectNote,
    resolveNote: row.resolveNote,
    resultTransactionId: row.resultTransactionId,
    resultVoucherOwnershipId: row.resultVoucherOwnershipId,
    resultTransactionStatus: context?.resultTransactionStatus ?? null,
    closedBy: row.closedById,
    closedByName: context?.closedByName ?? null,
    transaction: transaction ? { ...transaction, createdAt: transaction.createdAt.toISOString() } : null,
    voucher: voucher ? { ...voucher, redeemedAt: iso(voucher.redeemedAt) } : null,
    orderEarn: orderEarn ? { ...orderEarn, createdAt: orderEarn.createdAt.toISOString() } : null,
  };
}

/** Reads a member's filing: the fields its kind needs, and no others. Throws 400 otherwise. */
export function readFiling(input: unknown, nowMs = Date.now()): DisputeFiling {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new BadRequestException('Body must be an object');
  const body = input as Record<string, unknown>;
  const allowed = [
    'kind',
    'transactionId',
    'voucherOwnershipId',
    'orderReference',
    'purchasedOn',
    'purchaseAmount',
    'note',
  ];
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new BadRequestException(`Unknown field: ${unknown.join(', ')}`);
  if (typeof body.kind !== 'string' || !(DISPUTE_KINDS as readonly string[]).includes(body.kind))
    throw new BadRequestException(`kind must be one of ${DISPUTE_KINDS.join(', ')}`);
  const kind = body.kind as DisputeKind;
  const id = (field: 'transactionId' | 'voucherOwnershipId') => {
    const value = body[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !UUID.test(value)) throw new BadRequestException(`${field} must be a UUID`);
    return value;
  };
  const transactionId = id('transactionId');
  const voucherOwnershipId = id('voucherOwnershipId');
  if (
    body.note !== undefined &&
    (typeof body.note !== 'string' || body.note.trim().length > MEMBER_DISPUTE_NOTE_MAX_LENGTH)
  )
    throw new BadRequestException(`note must be at most ${MEMBER_DISPUTE_NOTE_MAX_LENGTH} characters`);
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined;
  const orderFields = ['orderReference', 'purchasedOn', 'purchaseAmount'].filter((key) => body[key] !== undefined);

  if (kind === 'NOT_CREDITED') {
    if (transactionId || voucherOwnershipId)
      throw new BadRequestException('A purchase that earned nothing is filed with its order, not a line');
    const orderReference = typeof body.orderReference === 'string' ? body.orderReference.trim() : '';
    if (!orderReference || orderReference.length > 100)
      throw new BadRequestException('orderReference must be 1–100 characters');
    const purchasedOn = body.purchasedOn;
    const day =
      typeof purchasedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(purchasedOn)
        ? Date.parse(`${purchasedOn}T00:00:00Z`)
        : NaN;
    if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== purchasedOn)
      throw new BadRequestException('purchasedOn must be a date, YYYY-MM-DD');
    if (day > Math.floor((nowMs + VN_OFFSET_MS) / DAY_MS) * DAY_MS)
      throw new BadRequestException('purchasedOn cannot be in the future');
    const purchaseAmount = body.purchaseAmount;
    if (typeof purchaseAmount !== 'number' || !Number.isSafeInteger(purchaseAmount) || purchaseAmount <= 0)
      throw new BadRequestException('purchaseAmount must be a whole number of ₫ above 0');
    return { kind, orderReference, purchasedOn: purchasedOn as string, purchaseAmount, note };
  }
  if (orderFields.length) throw new BadRequestException(`${orderFields.join(', ')} only go with NOT_CREDITED`);
  if (kind === 'RETURNED' && (!transactionId || voucherOwnershipId))
    throw new BadRequestException('RETURNED needs transactionId: the spend or claim');
  if (kind === 'VOUCHER_BROKEN' && (!voucherOwnershipId || transactionId))
    throw new BadRequestException('VOUCHER_BROKEN needs voucherOwnershipId: the used voucher');
  if (kind === 'NOT_ME' && !!transactionId === !!voucherOwnershipId)
    throw new BadRequestException('NOT_ME needs either transactionId (a spend or claim) or voucherOwnershipId (a use)');
  return { kind, transactionId, voucherOwnershipId, note };
}

function readIdempotencyKey(input: unknown) {
  const key = (input as { idempotencyKey?: unknown } | null)?.idempotencyKey;
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key))
    throw new BadRequestException('idempotencyKey must contain 1-100 letters, numbers, colons, underscores or hyphens');
  return key;
}

/** Where a write came from, as a member may know it: never which key, which person or which tool. */
function channelOf(write: TraceWrite): MemberDisputeChannel | null {
  if (write.request || write.requestAbsent === 'EXPIRED') return 'STORE_SYSTEM';
  switch (write.requestAbsent) {
    case 'MCP':
      return 'AI_APP';
    case 'CONSOLE':
      return 'SHOP_TEAM';
    case 'PORTAL':
      return 'YOU';
    case 'WORKER':
      return 'OCTAP';
    default:
      return null;
  }
}

/** A membership id from the path: anything but a UUID is no membership of theirs. */
function requireMembershipId(membershipId: string) {
  if (!UUID.test(membershipId)) throw new NotFoundException('Membership not found');
}

/**
 * Members' disputes (role gaps, Hiếu 2026-12-21): filed on the member portal, answered in the console.
 * The Owner and Business Developers see the inbox, reject with a reason and mark one handled; the fixes
 * that give the member something (reverse, reissue, earn for the order) are the Owner's, with an email
 * code, through the same services as their own routes.
 */
@Injectable()
export class DisputesService {
  constructor(
    private readonly repo: DisputesRepository,
    private readonly access: ConsoleOrganizationsRepository,
    private readonly reversal: ReversalService,
    private readonly rewards: RewardsService,
    private readonly earn: EarnService,
    private readonly trace: TraceService,
  ) {}

  async file(endUserId: string, membershipId: string, input: unknown): Promise<MemberPortalDispute> {
    requireMembershipId(membershipId);
    const filing = readFiling(input);
    try {
      return toMember(await this.repo.file(endUserId, membershipId, filing));
    } catch (error) {
      if (error instanceof DisputeFileError) throw FILE_PROBLEM[error.problem]();
      throw error;
    }
  }

  async forMember(endUserId: string, membershipId: string): Promise<MemberPortalDisputesResponse> {
    requireMembershipId(membershipId);
    const rows = await this.repo.forMember(endUserId, membershipId);
    if (!rows) throw new NotFoundException('Membership not found');
    return { disputes: rows.map(toMember) };
  }

  /**
   * The timeline of what the member's dispute is about, the one the Owner reads in Trace: the line,
   * the voucher copy, or the earn sent for the order. Fields are picked one by one: no request,
   * key, person, tool, digest or waiting reason reaches the member.
   */
  async evidence(endUserId: string, membershipId: string, disputeId: string): Promise<MemberDisputeEvidence> {
    requireMembershipId(membershipId);
    if (!UUID.test(disputeId)) throw new NotFoundException('Dispute not found');
    const dispute = await this.repo.findForMember(endUserId, membershipId, disputeId);
    if (!dispute) throw new NotFoundException('Dispute not found');
    const transactionId = dispute.transactionId ?? dispute.resultTransactionId;
    const subject = dispute.voucherOwnershipId
      ? { voucherOwnershipId: dispute.voucherOwnershipId }
      : transactionId
        ? { transactionId }
        : null;
    const writes = subject ? await this.trace.writesOf(dispute.organizationId, subject) : null;
    return {
      disputeId: dispute.id,
      steps: (writes ?? []).map((write) => ({
        step: write.step,
        timeline: write.timeline.map((moment) => ({
          kind: moment.kind,
          at: moment.at,
          ...(moment.by ? { by: moment.by } : {}),
        })),
        channel: channelOf(write),
        verified: write.record?.status === 'CONFIRMED',
      })),
    };
  }

  /** An Owner's or Business Developer's step on the organization, mapping a refused access to 403. */
  private async as<T>(
    kind: 'read' | 'editor' | 'owner',
    userId: string,
    organizationId: string,
    action: Parameters<ConsoleOrganizationsRepository['withAccess']>[3],
  ) {
    try {
      if (kind === 'read') return (await this.access.withAccess(userId, organizationId, false, action)) as T;
      if (kind === 'editor') return (await this.access.withEditorWriteAccess(userId, organizationId, action)) as T;
      return (await this.access.withOwnerAccess(userId, organizationId, action)) as T;
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException(
          kind === 'owner'
            ? 'Only an active Owner of an active organization can do this'
            : 'An active Owner or Business Developer of an active organization is required',
        );
      throw error;
    }
  }

  async list(userId: string, organizationId: string, status: unknown): Promise<ConsoleDisputesResponse> {
    const statuses = statusesOf(status);
    const rows = await this.as<Awaited<ReturnType<DisputesRepository['forOrganization']>>>(
      'read',
      userId,
      organizationId,
      (tx) => this.repo.forOrganization(tx, organizationId, statuses),
    );
    return this.withContext(organizationId, rows);
  }

  /**
   * The same list for a System Admin, of any organization in any status (suspension, closure, a
   * complaint to OctaP). View only: OctaP never resolves a dispute for the business. The read is
   * recorded in the organization's audit log (`platform.disputes.read`) after it succeeds.
   */
  async platformList(userId: string, organizationId: string, status: unknown): Promise<ConsoleDisputesResponse> {
    const statuses = statusesOf(status);
    let rows: Awaited<ReturnType<DisputesRepository['forOrganization']>>;
    try {
      rows = await this.access.withPlatformAdmin(userId, organizationId, async (tx) => {
        const db = tx as unknown as DrizzleDb;
        const found = await this.repo.forOrganization(db, organizationId, statuses);
        await recordPlatformRead(db, organizationId, 'platform.disputes.read', {
          filters: { status: typeof status === 'string' ? status : null },
        });
        return found;
      });
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin access is required');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Organization not found');
      throw error;
    }
    return this.withContext(organizationId, rows);
  }

  private async withContext(
    organizationId: string,
    rows: Awaited<ReturnType<DisputesRepository['forOrganization']>>,
  ): Promise<ConsoleDisputesResponse> {
    const context = await this.repo.context(
      organizationId,
      rows.map((row) => row.dispute),
    );
    return { items: rows.map((row) => toConsole(row.dispute, row.memberName, context.get(row.dispute.id))) };
  }

  private async open(organizationId: string, disputeId: string) {
    if (!UUID.test(disputeId)) throw new NotFoundException('Dispute not found');
    // Callers check access first, so whether a dispute exists says nothing to an outsider.
    const row = await this.repo.find(organizationId, disputeId);
    if (!row) throw new NotFoundException('Dispute not found');
    if (row.dispute.status !== 'OPEN') throw new ConflictException('This dispute is already closed');
    return row.dispute;
  }

  private async closeAs(
    kind: 'editor' | 'owner',
    userId: string,
    organizationId: string,
    disputeId: string,
    closing: Parameters<typeof closeDispute>[3],
  ): Promise<ConsoleDispute> {
    const closed = await this.as<DisputeRow | undefined>(kind, userId, organizationId, async (tx) => {
      // Points for the order on their way close it themselves once confirmed: a "rejected" dispute
      // whose points then arrive would tell the member two things.
      if (await this.repo.pointsOnTheWay(tx, organizationId, disputeId))
        throw conflictCode(
          DISPUTE_POINTS_ON_THE_WAY,
          'Points for this order are on their way: it closes itself once they are confirmed. To answer it another way, cancel that earn first.',
        );
      return closeDispute(tx, organizationId, disputeId, { ...closing, closedById: userId });
    });
    if (!closed) throw new ConflictException('This dispute is already closed');
    return this.view(organizationId, disputeId);
  }

  private async view(organizationId: string, disputeId: string): Promise<ConsoleDispute> {
    const row = (await this.repo.find(organizationId, disputeId))!;
    const context = await this.repo.context(organizationId, [row.dispute]);
    return toConsole(row.dispute, row.memberName, context.get(row.dispute.id));
  }

  async reject(userId: string, organizationId: string, disputeId: string, input: unknown) {
    const reason = readReason(input, DISPUTE_REJECT_REASONS);
    await this.as('editor', userId, organizationId, async () => undefined);
    const dispute = await this.open(organizationId, disputeId);
    const fitting: readonly string[] = DISPUTE_REJECT_REASONS_BY_KIND[dispute.kind];
    if (!fitting.includes(reason.reasonCode))
      throw new BadRequestException(`A ${dispute.kind} dispute is rejected for one of ${fitting.join(', ')}`);
    return this.closeAs('editor', userId, organizationId, disputeId, {
      status: 'REJECTED',
      rejectReason: reason.reasonCode,
      rejectNote: reason.note,
    });
  }

  async resolve(userId: string, organizationId: string, disputeId: string, input: unknown) {
    if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input)))
      throw new BadRequestException('Body must be an object');
    const body = (input ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(body).filter((key) => key !== 'note');
    if (unknown.length) throw new BadRequestException(`Unknown field: ${unknown.join(', ')}`);
    await this.as('editor', userId, organizationId, async () => undefined);
    await this.open(organizationId, disputeId);
    return this.closeAs('editor', userId, organizationId, disputeId, {
      status: 'RESOLVED',
      resolution: 'HANDLED',
      resolveNote: readNote(body.note),
    });
  }

  /** Reverses the disputed spend or claim (`RETURNED`, or `NOT_ME` on one): the Owner, with a reason. */
  async reverse(userId: string, organizationId: string, disputeId: string, input: unknown) {
    await this.as('owner', userId, organizationId, async () => undefined);
    const dispute = await this.open(organizationId, disputeId);
    if (!dispute.transactionId) throw new ConflictException('This dispute is not about a spend or claim');
    // The dispute closes in the reversal's own transaction: if someone closed it meanwhile, nothing is reversed.
    await this.reversal.reverseFromConsole(userId, organizationId, dispute.transactionId, input, (tx, reversalId) =>
      this.closeInFix(tx, userId, organizationId, disputeId, {
        status: 'RESOLVED',
        resolution: 'REVERSED',
        resultTransactionId: reversalId,
      }),
    );
    return this.view(organizationId, disputeId);
  }

  private async closeInFix(
    tx: DrizzleDb,
    userId: string,
    organizationId: string,
    disputeId: string,
    closing: Parameters<typeof closeDispute>[3],
  ) {
    const closed = await closeDispute(tx, organizationId, disputeId, { ...closing, closedById: userId });
    if (!closed) throw new ConflictException('This dispute is already closed');
  }

  /** Reissues the disputed used voucher (`VOUCHER_BROKEN`, or `NOT_ME` on a use): the Owner. */
  async reissue(userId: string, organizationId: string, disputeId: string, input: unknown) {
    const idempotencyKey = readIdempotencyKey(input);
    // Access is checked in its own transaction first: the fix runs under the tenant's RLS, which can't
    // read memberships. An Owner removed in the moment between still fixes this once (accepted gap).
    await this.as('owner', userId, organizationId, async () => undefined);
    const dispute = await this.open(organizationId, disputeId);
    if (!dispute.voucherOwnershipId) throw new ConflictException('This dispute is not about a used voucher');
    // As with a reversal, the dispute closes in the reissue's transaction.
    await this.rewards.reissueVoucher(
      organizationId,
      dispute.voucherOwnershipId,
      { idempotencyKey, reason: REISSUE_REASON[dispute.kind === 'NOT_ME' ? 'NOT_ME' : 'VOUCHER_BROKEN'] },
      (tx, newOwnershipId) =>
        this.closeInFix(tx, userId, organizationId, disputeId, {
          status: 'RESOLVED',
          resolution: 'REISSUED',
          resultVoucherOwnershipId: newOwnershipId,
        }),
    );
    return this.view(organizationId, disputeId);
  }

  /**
   * Earns for the disputed order (`NOT_CREDITED`): the Owner, with the amount, as an API earn would.
   * The dispute stays open until the earn is confirmed, then closes as `CREDITED`.
   */
  async credit(userId: string, organizationId: string, disputeId: string, input: unknown) {
    const idempotencyKey = readIdempotencyKey(input);
    const purchaseAmount = (input as { purchaseAmount?: unknown }).purchaseAmount;
    if (typeof purchaseAmount !== 'number' || !Number.isSafeInteger(purchaseAmount) || purchaseAmount <= 0)
      throw new BadRequestException('purchaseAmount must be a whole number of ₫ above 0');
    const unknown = Object.keys(input as object).filter((key) => !['idempotencyKey', 'purchaseAmount'].includes(key));
    if (unknown.length) throw new BadRequestException(`Unknown field: ${unknown.join(', ')}`);
    // Access first, as in reissue (same accepted gap).
    await this.as('owner', userId, organizationId, async () => undefined);
    const dispute = await this.open(organizationId, disputeId);
    if (dispute.kind !== 'NOT_CREDITED')
      throw new ConflictException('Only a purchase that earned nothing is earned for');
    // One earn per order, matched as the member may have typed it ("hd 0012" is the store's "HD-0012"):
    // the earn itself only refuses the exact text. A retry under the same key replays as usual.
    // The exact text is the earn's own check, which also replays a retry under the same key.
    const holder = await this.repo.orderEarn(organizationId, dispute.orderReference!);
    if (holder && holder.receiptReference !== dispute.orderReference)
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: ORDER_ALREADY_EARNED,
        message: `Order "${holder.receiptReference}" already earned points in transaction ${holder.id}`,
        receiptReference: holder.receiptReference,
        transactionId: holder.id,
      });
    const earned = await this.earn.executeEarn(organizationId, {
      organizationEndUserId: dispute.organizationCustomerId,
      purchaseAmount,
      idempotencyKey,
      receiptReference: dispute.orderReference!,
      metadata: { disputeId },
    });
    await this.repo.noteCreditSent(organizationId, disputeId, earned.transactionId);
    // An earn of 0 points is confirmed at once, never on chain, so nothing else would close it.
    if (earned.status === 'CONFIRMED')
      await this.as<DisputeRow | undefined>('owner', userId, organizationId, (tx) =>
        closeDispute(
          tx,
          organizationId,
          disputeId,
          { status: 'RESOLVED', resolution: 'CREDITED', resultTransactionId: earned.transactionId, closedById: userId },
          { auditAlways: true },
        ),
      );
    return this.view(organizationId, disputeId);
  }
}

/** The statuses a dispute list asks for: all, `OPEN`, or `CLOSED` (resolved or rejected). */
function statusesOf(status: unknown): DisputeStatus[] {
  const statuses: DisputeStatus[] =
    status === undefined
      ? ['OPEN', 'RESOLVED', 'REJECTED']
      : status === 'OPEN'
        ? ['OPEN']
        : status === 'CLOSED'
          ? ['RESOLVED', 'REJECTED']
          : [];
  if (!statuses.length) throw new BadRequestException('status must be OPEN or CLOSED');
  return statuses;
}
