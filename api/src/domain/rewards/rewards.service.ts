import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { RewardsRepository, RewardsRuleError, type VoucherActor } from '#infra/db/repositories/rewards.repository.js';
import { voucherActorRef } from '#infra/db/repositories/voucher-events.js';
import { OperationPayloadConflictError } from '#infra/db/repositories/operations.repository.js';
import type { voucherApprovalRequests, vouchers } from '#infra/db/schema/rewards.schema.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import {
  VoucherCopiesRepository,
  type VoucherCopyFilter,
  type VoucherCopyRow,
} from '#infra/db/repositories/voucher-copies.repository.js';
import { PosRedemptionService } from '../credits/pos-redemption.service.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { requireProgramConfig } from '../programs/program-config.js';
import { assertVoucherDatesAhead, validateVoucher } from './voucher-validation.js';
import { mapMemberEligibilityError } from '../credits/member-eligibility-error.js';
import {
  VOUCHER_MIN_USE_WINDOW_MS,
  type CreateVoucherRequest,
  type UpdateVoucherRequest,
  type VoucherDto,
  type ClaimVoucherRequest,
  type ClaimVoucherResponse,
  type GrantVoucherRequest,
  type ReissueVoucherRequest,
  VOUCHER_REISSUE_MAX_REASON_LENGTH,
  type VoucherApprovalDto,
  type VoucherOwnershipDto,
  type VoucherCopyCounts,
  type VoucherCopyDto,
  type VoucherCopyPage,
  type VoucherOwnershipStatus,
} from '@octap/contracts';

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** postgres-js reports `code` directly; drizzle wraps it in an error whose `cause` carries it. */
function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  return e?.code === '23505' || e?.cause?.code === '23505';
}

/** Maps the repositories' rule errors to the HTTP status a merchant can act on; others pass through. */
export function toHttpError(error: unknown): unknown {
  if (error instanceof RewardsRuleError) {
    if (error.kind === 'NOT_FOUND') return new NotFoundException(error.message);
    if (error.kind === 'CONFLICT') return new ConflictException(error.message);
    if (error.kind === 'FORBIDDEN') return new ForbiddenException(error.message);
    return new BadRequestException(error.message);
  }
  if (error instanceof OperationPayloadConflictError) return new ConflictException(error.message);
  return mapMemberEligibilityError(error);
}

async function mapErrors<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw toHttpError(error);
  }
}

@Injectable()
export class RewardsService {
  constructor(
    private readonly rewardsRepo: RewardsRepository,
    private readonly creditsRepo: CreditsRepository,
    private readonly posRedemption: PosRedemptionService,
    private readonly programsRepo: ProgramsRepository,
    private readonly copiesRepo: VoucherCopiesRepository,
  ) {}

  /**
   * `actor` decides whether asking for `ACTIVE` publishes or waits for an Owner's approval (see
   * `VoucherActor`). `tx` joins the caller's transaction, e.g. the console's access check.
   */
  async createVoucher(
    organizationId: string,
    req: CreateVoucherRequest,
    actor: VoucherActor,
    tx?: DrizzleDb,
  ): Promise<VoucherDto> {
    if (!req?.code || !req.title || (!req.discountType && !req.terms)) {
      throw new BadRequestException('code, title, and either discountType or terms are required');
    }
    validateVoucher(req);
    assertVoucherDatesAhead(req);
    const existing = await this.rewardsRepo.findVoucherByCode(organizationId, req.code, tx);
    if (existing) {
      throw new ConflictException(`Voucher with code "${req.code}" already exists for this organization`);
    }
    if ((req.status ?? 'ACTIVE') === 'ACTIVE') {
      if (req.expiresAt && Date.parse(req.expiresAt) < Date.now() + VOUCHER_MIN_USE_WINDOW_MS) {
        throw new BadRequestException('A voucher must stay valid for at least 24 hours to be activated');
      }
      await requireProgramConfig(this.programs(tx), organizationId);
    }

    const created = await mapErrors(
      this.rewardsRepo.createVoucher(
        {
          organizationId,
          code: req.code,
          title: req.title,
          description: req.description,
          pointsCost: req.pointsCost ?? 0,
          discountType: req.discountType,
          discountValue: req.discountValue,
          terms: req.terms,
          totalSupply: req.totalSupply,
          perMemberLimit: req.perMemberLimit,
          startsAt: req.startsAt ? new Date(req.startsAt) : undefined,
          expiresAt: req.expiresAt ? new Date(req.expiresAt) : undefined,
          validForDays: req.validForDays,
          metadata: req.metadata,
          status: req.status,
          campaignId: req.campaignId,
        },
        tx,
        actor,
      ),
    );

    return this.withApproval(organizationId, created, tx);
  }

  /** Each with its latest approval request. */
  /**
   * The catalog, newest first. Revoked vouchers are left out unless `query.revoked` is `'true'`, which
   * lists only them (the console's own tab).
   */
  async listVouchers(organizationId: string, query: unknown): Promise<VoucherDto[]> {
    const revoked = parseRevokedFilter(query);
    await this.rewardsRepo.expireDueFor(organizationId, { memberVouchers: 'none' });
    const list = await this.rewardsRepo.listVouchersByOrganization(organizationId, { revoked });
    const approvals = await this.rewardsRepo.latestApprovals(
      organizationId,
      list.map((v) => v.id),
    );
    const counts = await this.copiesRepo.counts(
      organizationId,
      list.map((v) => v.id),
    );
    return list.map((v) => withCopyCounts(this.mapVoucherDto(v, approvals.get(v.id) ?? null), counts));
  }

  async getVoucher(organizationId: string, voucherId: string): Promise<VoucherDto> {
    await this.rewardsRepo.expireDueFor(organizationId, { vouchers: { ids: [voucherId] }, memberVouchers: 'none' });
    const voucher = await this.findVoucher(organizationId, voucherId);
    const dto = await this.withApproval(organizationId, voucher);
    return withCopyCounts(dto, await this.copiesRepo.counts(organizationId, [voucherId]));
  }

  /**
   * One voucher's copies, newest first (planning §5.1). Copies past their deadline are expired first,
   * so the page never shows one as AVAILABLE. Another organization's voucher is a 404.
   */
  async listVoucherCopies(organizationId: string, voucherId: string, input: unknown): Promise<VoucherCopyPage> {
    const filter = parseCopyQuery(input);
    await this.rewardsRepo.expireDueFor(organizationId, { vouchers: 'none', memberVouchers: { voucherId } });
    const rows = await this.copiesRepo.page(organizationId, voucherId, filter);
    if (rows === null) throw new NotFoundException(`Voucher with id ${voucherId} not found`);
    // One row past the page says whether another page follows.
    const page = rows.slice(0, filter.limit);
    return {
      items: page.map(toVoucherCopyDto),
      nextCursor: rows.length > filter.limit ? page[page.length - 1].ownership.id : null,
    };
  }

  private async findVoucher(organizationId: string, voucherId: string) {
    const voucher = await this.rewardsRepo.findVoucherById(organizationId, voucherId);
    if (!voucher || voucher.organizationId !== organizationId) {
      throw new NotFoundException(`Voucher with id ${voucherId} not found`);
    }
    return voucher;
  }

  /** Reads on `tx` when given, so a write's own transaction sees its request. */
  private async withApproval(
    organizationId: string,
    voucher: typeof vouchers.$inferSelect,
    tx?: DrizzleDb,
  ): Promise<VoucherDto> {
    const approvals = await this.rewardsRepo.latestApprovals(organizationId, [voucher.id], tx);
    return this.mapVoucherDto(voucher, approvals.get(voucher.id) ?? null);
  }

  /** A Business Developer asks an Owner to take a draft live (organizations that require approval). */
  async submitVoucher(organizationId: string, voucherId: string, userId: string, tx?: DrizzleDb) {
    const voucher = await mapErrors(this.rewardsRepo.submitVoucher(organizationId, voucherId, userId, tx));
    return this.withApproval(organizationId, voucher, tx);
  }

  async withdrawVoucher(organizationId: string, voucherId: string, userId: string, tx?: DrizzleDb) {
    const voucher = await mapErrors(this.rewardsRepo.withdrawVoucher(organizationId, voucherId, userId, tx));
    return this.withApproval(organizationId, voucher, tx);
  }

  /**
   * Publishing starts, as when an Owner activates it, after the same checks, made now.
   * `approvalRequestId` is the submission the Owner reviewed (409 when it was submitted again since).
   */
  async approveVoucher(
    organizationId: string,
    voucherId: string,
    ownerId: string,
    approvalRequestId: string,
    tx?: DrizzleDb,
  ) {
    await requireProgramConfig(this.programs(tx), organizationId);
    const voucher = await mapErrors(
      this.rewardsRepo.reviewVoucher(organizationId, voucherId, ownerId, { approve: true, approvalRequestId }, tx),
    );
    return this.withApproval(organizationId, voucher, tx);
  }

  async rejectVoucher(
    organizationId: string,
    voucherId: string,
    ownerId: string,
    approvalRequestId: string,
    reason: string,
    tx?: DrizzleDb,
  ) {
    const voucher = await mapErrors(
      this.rewardsRepo.reviewVoucher(
        organizationId,
        voucherId,
        ownerId,
        { approve: false, approvalRequestId, reason },
        tx,
      ),
    );
    return this.withApproval(organizationId, voucher, tx);
  }

  /**
   * The Owner takes back a published voucher nobody ever claimed or was given (a soft delete). The
   * route checks the Owner and the reason; the repository checks the voucher under its lock.
   */
  async revokeVoucher(organizationId: string, voucherId: string, ownerId: string, reason: string, tx?: DrizzleDb) {
    const voucher = await mapErrors(this.rewardsRepo.revokeVoucher(organizationId, voucherId, ownerId, reason, tx));
    return this.withApproval(organizationId, voucher, tx);
  }

  async claimVoucher(
    organizationId: string,
    voucherId: string,
    req: ClaimVoucherRequest,
  ): Promise<ClaimVoucherResponse> {
    if (!req || typeof req.organizationEndUserId !== 'string' || !UUID_PATTERN.test(req.organizationEndUserId)) {
      throw new BadRequestException('organizationEndUserId must be a UUID');
    }
    // Every claim now goes through the chain, and only a new key can retry one that was cancelled.
    const key = req.idempotencyKey;
    if (typeof key !== 'string' || !/^[a-zA-Z0-9:_-]{1,100}$/.test(key)) {
      throw new BadRequestException(
        'idempotencyKey must contain 1-100 letters, numbers, colons, underscores or hyphens',
      );
    }
    const voucher = await this.findVoucher(organizationId, voucherId);
    // A retry under an accepted key skips these: it only reports or resumes the existing claim.
    const isNewClaim = !(await this.creditsRepo.findOperationForClaim(organizationId, key));
    if (isNewClaim) {
      await this.requireChainMember(organizationId, req.organizationEndUserId);
    }
    const claim = await this.reserveClaim(organizationId, voucherId, req.organizationEndUserId, key);
    // A free claim is the worker's to record; there is nothing for the customer to sign.
    if (claim.status !== 'RESERVED' || !claim.transactionId) return claim;

    if (!isNewClaim) await requireProgramConfig(this.programsRepo, organizationId);
    const hold = await this.creditsRepo.findVoucherClaimHold(organizationId, key);
    if (!hold) throw new ConflictException('Claim reservation is missing');
    const sponsored = await this.posRedemption.sponsorReservation(
      organizationId,
      { organizationEndUserId: req.organizationEndUserId, pointsAmount: claim.pointsCost!, idempotencyKey: key },
      { ...hold, voucherTermsId: voucher.suiTermsId ?? undefined },
    );
    if (sponsored.status !== 'PENDING') return this.getClaim(organizationId, claim.voucherOwnershipId);
    return { ...claim, digest: sponsored.digest, transactionBytes: sponsored.transactionBytes };
  }

  async getClaim(organizationId: string, ownershipId: string): Promise<ClaimVoucherResponse> {
    await this.rewardsRepo.expireDueFor(organizationId, { vouchers: 'none', memberVouchers: { ownershipId } });
    return mapErrors(this.rewardsRepo.getClaim(organizationId, ownershipId));
  }

  /**
   * Gives a customer a voucher without spending their points. The worker records it on-chain. From
   * the console (V3) the Owner's `reason` goes with it, and the give is audited with it.
   */
  async grantVoucher(
    organizationId: string,
    voucherId: string,
    req: GrantVoucherRequest,
    given: { reason?: string } = {},
  ): Promise<ClaimVoucherResponse> {
    if (typeof req.organizationEndUserId !== 'string' || !UUID_PATTERN.test(req.organizationEndUserId)) {
      throw new BadRequestException('organizationEndUserId must be a UUID');
    }
    if (typeof req.idempotencyKey !== 'string' || !/^[a-zA-Z0-9:_-]{1,100}$/.test(req.idempotencyKey)) {
      throw new BadRequestException(
        'idempotencyKey must contain 1-100 letters, numbers, colons, underscores or hyphens',
      );
    }
    await this.findVoucher(organizationId, voucherId);
    if (!(await this.creditsRepo.findOperationForClaim(organizationId, req.idempotencyKey))) {
      await this.requireChainMember(organizationId, req.organizationEndUserId);
    }
    return this.reserveClaim(organizationId, voucherId, req.organizationEndUserId, req.idempotencyKey, {
      grant: true,
      reason: given.reason,
    });
  }

  /**
   * Gives a customer a used voucher's benefit back as a new voucher of the same kind (OCT-263), for
   * example when the booking it paid for was cancelled in time. Whether it was in time is the
   * business's call: OctaP holds no bookings. The worker records the new voucher on-chain as a grant.
   */
  async reissueVoucher(
    organizationId: string,
    usedOwnershipId: string,
    req: ReissueVoucherRequest,
  ): Promise<ClaimVoucherResponse> {
    if (typeof req.idempotencyKey !== 'string' || !/^[a-zA-Z0-9:_-]{1,100}$/.test(req.idempotencyKey)) {
      throw new BadRequestException(
        'idempotencyKey must contain 1-100 letters, numbers, colons, underscores or hyphens',
      );
    }
    const reason = typeof req.reason === 'string' ? req.reason.trim() : '';
    if (!reason || reason.length > VOUCHER_REISSUE_MAX_REASON_LENGTH) {
      throw new BadRequestException(`reason must be 1-${VOUCHER_REISSUE_MAX_REASON_LENGTH} characters`);
    }
    const used = await this.getClaim(organizationId, usedOwnershipId);
    if (!(await this.creditsRepo.findOperationForClaim(organizationId, req.idempotencyKey))) {
      await this.requireChainMember(organizationId, used.organizationEndUserId);
    }
    try {
      return await this.rewardsRepo.reissueVoucher(organizationId, usedOwnershipId, req.idempotencyKey, reason);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('This voucher was already reissued');
      throw toHttpError(error);
    }
  }

  async updateVoucher(
    organizationId: string,
    voucherId: string,
    req: UpdateVoucherRequest,
    actor: VoucherActor,
    tx?: DrizzleDb,
    /** The `updatedAt` an Owner reviewed, for an activation while approval is required (OCT-324). */
    expectedUpdatedAt: Date | null = null,
  ): Promise<VoucherDto> {
    validateVoucher(req, true);
    if (!Object.keys(req).length) throw new BadRequestException('Provide at least one voucher field');
    if (req.status === 'ACTIVE') await requireProgramConfig(this.programs(tx), organizationId);
    const { startsAt, expiresAt, ...fields } = req;
    const patch = {
      ...fields,
      ...(startsAt !== undefined ? { startsAt: startsAt === null ? null : new Date(startsAt) } : {}),
      ...(expiresAt !== undefined ? { expiresAt: expiresAt === null ? null : new Date(expiresAt) } : {}),
    };
    try {
      const updated = await this.rewardsRepo.updateVoucher(
        organizationId,
        voucherId,
        patch,
        (merged, current) => {
          validateVoucher({
            code: merged.code,
            title: merged.title,
            description: merged.description ?? undefined,
            pointsCost: merged.pointsCost,
            discountType: (merged.discountType ?? undefined) as CreateVoucherRequest['discountType'],
            discountValue: merged.discountValue ?? undefined,
            terms: merged.terms ?? undefined,
            totalSupply: merged.totalSupply,
            perMemberLimit: merged.perMemberLimit,
            startsAt: merged.startsAt?.toISOString(),
            expiresAt: merged.expiresAt?.toISOString(),
            validForDays: merged.validForDays,
          });
          assertVoucherDatesAhead(merged, current);
        },
        tx,
        actor,
        expectedUpdatedAt,
      );
      return await this.withApproval(organizationId, updated, tx);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('Voucher code already exists');
      throw toHttpError(error);
    }
  }

  async listMemberVouchers(organizationId: string, organizationEndUserId: string): Promise<VoucherOwnershipDto[]> {
    const memberOrgId = await this.creditsRepo.findMemberOrganizationId(organizationEndUserId);
    if (memberOrgId !== organizationId) {
      throw new NotFoundException(`Member ${organizationEndUserId} was not found for this organization`);
    }
    // The member's vouchers, and the catalog entries they embed.
    await this.rewardsRepo.expireDueFor(organizationId, { memberVouchers: { memberId: organizationEndUserId } });
    const ownerships = await this.rewardsRepo.listOwnershipsByMember(organizationId, organizationEndUserId);
    return ownerships
      .filter((o) => o.voucher.organizationId === organizationId)
      .map((o) => ({
        id: o.id,
        refundPolicy: o.refundPolicySnapshot,
        voucherId: o.voucherId,
        organizationEndUserId: o.organizationCustomerId,
        serialCode: o.serialCode,
        status: o.status,
        claimedAt: o.claimedAt.toISOString(),
        redeemedAt: o.redeemedAt?.toISOString() ?? null,
        expiresAt: o.expiresAt?.toISOString() ?? null,
        reissuedFromOwnershipId: o.reissuedFromOwnershipId,
        voucher: this.mapVoucherDto(o.voucher),
      }));
  }

  private async requireChainMember(organizationId: string, organizationEndUserId: string): Promise<void> {
    await requireProgramConfig(this.programsRepo, organizationId);
    if (!(await this.creditsRepo.findBeneficiaryAddress(organizationId, organizationEndUserId))) {
      throw new BadRequestException('Member has no linked Sui address');
    }
  }

  private async reserveClaim(
    organizationId: string,
    voucherId: string,
    organizationEndUserId: string,
    key: string,
    options: { grant?: boolean; reason?: string } = {},
  ): Promise<ClaimVoucherResponse> {
    try {
      return await this.rewardsRepo.claimVoucher(organizationId, voucherId, organizationEndUserId, key, options);
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictException('Claim conflicts with an existing operation or voucher ownership');
      throw toHttpError(error);
    }
  }

  /**
   * Program lookups on the caller's transaction when there is one. A query on another pooled
   * connection while that transaction holds its own would need two connections per request, and
   * enough concurrent requests could then hold the whole pool while each waits for a second one.
   */
  private programs(tx?: DrizzleDb) {
    return { findByOrganization: (organizationId: string) => this.programsRepo.findByOrganization(organizationId, tx) };
  }

  /** `approval` is left out where it was not read (a member's vouchers). */
  private mapVoucherDto(
    voucher: typeof vouchers.$inferSelect,
    approval?: typeof voucherApprovalRequests.$inferSelect | null,
  ): VoucherDto {
    return toVoucherDto(voucher, approval);
  }
}

/** A user or an API key from its pair of columns; `null` when neither is recorded. */
function mapApproval(row: typeof voucherApprovalRequests.$inferSelect): VoucherApprovalDto {
  return {
    id: row.id,
    status: row.status,
    submittedBy: voucherActorRef(row.submittedByUserId, row.submittedByCredentialId),
    submittedAt: row.submittedAt.toISOString(),
    reviewedById: row.reviewedById,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    reason: row.reason,
    snapshot: row.snapshot,
  };
}

/** A voucher row as the API returns it. `approval` is left out where it was not read (a member's vouchers). */
export function toVoucherDto(
  voucher: typeof vouchers.$inferSelect,
  approval?: typeof voucherApprovalRequests.$inferSelect | null,
): VoucherDto {
  return {
    id: voucher.id,
    organizationId: voucher.organizationId,
    code: voucher.code,
    title: voucher.title,
    description: voucher.description,
    pointsCost: Number(voucher.pointsCost),
    discountType: voucher.discountType,
    discountValue: voucher.discountValue,
    terms: voucher.terms,
    publishStatus: voucher.publishStatus,
    suiTermsId: voucher.suiTermsId,
    refundPolicy: voucher.refundPolicySnapshot,
    totalSupply: voucher.totalSupply,
    perMemberLimit: voucher.perMemberLimit,
    claimedCount: voucher.claimedCount,
    status: voucher.status,
    startsAt: voucher.startsAt ? new Date(voucher.startsAt).toISOString() : null,
    expiresAt: voucher.expiresAt ? new Date(voucher.expiresAt).toISOString() : null,
    validForDays: voucher.validForDays,
    metadata: voucher.metadata as Record<string, unknown> | null,
    ...(approval !== undefined ? { approval: approval && mapApproval(approval) } : {}),
    batchId: voucher.importBatchId,
    campaignId: voucher.campaignId,
    createdBy: voucherActorRef(voucher.createdByUserId, voucher.createdByCredentialId),
    activatedBy: voucherActorRef(voucher.activatedByUserId, voucher.activatedByCredentialId),
    activatedAt: voucher.activatedAt ? new Date(voucher.activatedAt).toISOString() : null,
    revocation:
      voucher.revokedAt && voucher.revokeReason !== null
        ? {
            revokedAt: new Date(voucher.revokedAt).toISOString(),
            revokedBy: voucherActorRef(voucher.revokedByUserId, null),
            reason: voucher.revokeReason,
          }
        : null,
    createdAt: new Date(voucher.createdAt).toISOString(),
    updatedAt: new Date(voucher.updatedAt).toISOString(),
  };
}

/** `?revoked=true` lists only the revoked vouchers; absent or `false`, everything else. */
function parseRevokedFilter(query: unknown): boolean {
  const { revoked, ...rest } = query as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw new BadRequestException('Only revoked may be sent');
  if (revoked === undefined || revoked === 'false') return false;
  if (revoked === 'true') return true;
  throw new BadRequestException('revoked must be true or false');
}

function withCopyCounts(dto: VoucherDto, counts: Map<string, VoucherCopyCounts>): VoucherDto {
  const found = counts.get(dto.id);
  return found ? { ...dto, copyCounts: found } : dto;
}

const COPY_QUERY_KEYS = ['status', 'serial', 'limit', 'cursor'];
const COPY_STATUSES: readonly VoucherOwnershipStatus[] = ['AVAILABLE', 'RESERVED', 'REDEEMED', 'EXPIRED', 'CANCELLED'];

/** `VoucherCopyQuery` from the query string; anything malformed is a 400, never an empty page. */
function parseCopyQuery(input: unknown): VoucherCopyFilter {
  const query = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const unknown = Object.keys(query).filter((key) => !COPY_QUERY_KEYS.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
  const limit = query.limit === undefined ? 25 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('limit must be 1–100');
  if (query.cursor !== undefined && (typeof query.cursor !== 'string' || !UUID_PATTERN.test(query.cursor)))
    throw new BadRequestException('Invalid cursor');
  let statuses: VoucherOwnershipStatus[] | undefined;
  if (query.status !== undefined) {
    const parts = typeof query.status === 'string' ? query.status.split(',') : [];
    if (!parts.length || parts.some((part) => !COPY_STATUSES.includes(part as VoucherOwnershipStatus)))
      throw new BadRequestException(`status must be a comma-separated list of ${COPY_STATUSES.join(', ')}`);
    statuses = parts as VoucherOwnershipStatus[];
  }
  if (
    query.serial !== undefined &&
    (typeof query.serial !== 'string' || query.serial.length < 1 || query.serial.length > 100)
  )
    throw new BadRequestException('serial must be 1-100 characters');
  return {
    limit,
    cursor: query.cursor as string | undefined,
    statuses,
    serialPrefix: query.serial as string | undefined,
  };
}

function toVoucherCopyDto(row: VoucherCopyRow): VoucherCopyDto {
  const { ownership } = row;
  return {
    id: ownership.id,
    voucherId: ownership.voucherId,
    serialCode: ownership.serialCode,
    status: ownership.status,
    refundPolicy: ownership.refundPolicySnapshot,
    claimedAt: ownership.claimedAt.toISOString(),
    redeemedAt: ownership.redeemedAt?.toISOString() ?? null,
    expiresAt: ownership.expiresAt?.toISOString() ?? null,
    reissuedFromOwnershipId: ownership.reissuedFromOwnershipId,
    member: row.member,
    issuedVia: ownership.issuedVia,
    pointsPaid: row.pointsPaid,
    orderReference: row.orderReference,
    claimDigest: row.claimDigest,
    useDigest: row.useDigest,
    reason: ownership.giveReason ?? ownership.reissueReason ?? null,
  };
}
