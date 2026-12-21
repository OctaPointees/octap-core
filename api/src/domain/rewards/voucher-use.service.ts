import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type {
  CancelVoucherUseRequest,
  CancelVoucherUseResponse,
  CancelledBy,
  FinalizeVoucherUseRequest,
  PrepareVoucherUseRequest,
  PrepareVoucherUseResponse,
  PrepareVoucherUsesRequest,
  PrepareVoucherUsesResponse,
  RedeemVoucherResponse,
  RedeemVouchersResponse,
  RedeemedVoucher,
  VoucherUseItem,
} from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { CreditsRepository, voucherClaimReference } from '#infra/db/repositories/credits.repository.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import { RESERVE_TTL_SECONDS, expirationOf } from '../credits/pos-redemption.service.js';
import { toHttpError } from './rewards.service.js';
import { mapHoldCancelError } from '../credits/hold-cancel-error.js';
import { SponsoredTransactionService } from '../identity/sponsored-transaction.service.js';
import { SuiTransactionBuilderClient } from '#infra/clients/sui/sui-transaction-builder.client.js';
import { markWaiting } from '#domain/identity/signer-waiting.js';

interface CachedUse {
  organizationId: string;
  organizationEndUserId: string;
  /** Every voucher of the use, in `serialCode` order. */
  voucherOwnershipIds: string[];
  operationId: string;
  idempotencyKey: string;
  transactionBytes: string;
  orderReference: string | null;
}

type Prepared = Awaited<ReturnType<RewardsRepository['reserveVoucherUse']>>;
type PrepareRequest = (PrepareVoucherUseRequest | PrepareVoucherUsesRequest) & {
  serialCode?: unknown;
  serialCodes?: unknown;
};

export const useKey = (digest: string) => `voucher-use:reserve:${digest}`;
const useIdemKey = (organizationId: string, idempotencyKey: string) =>
  `voucher-use:idem:${organizationId}:${idempotencyKey}`;
const SERIAL = /^[a-zA-Z0-9_-]{1,100}$/;
/** Printable characters only: it is the merchant's own reference, never a place for personal data. */
const ORDER_REFERENCE = /^[\x20-\x7E]{1,100}$/;
export const MAX_VOUCHERS_PER_USE = 5;

/**
 * Customer-signed voucher use. A merchant's API key can only ask: `prepare` returns bytes for the
 * customer's device, and only their signature lets `credit_account::use_voucher` mark a voucher used.
 * Several vouchers of one customer go in one transaction, one call each, so one signature marks all of
 * them used or none. Same digest-first lifecycle as `PosRedemptionService`, and the indexer and
 * `ChainOutcomeReconciler` settle it the same way if the answer here is lost.
 */
@Injectable()
export class VoucherUseService {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly rewardsRepo: RewardsRepository,
    private readonly creditsRepo: CreditsRepository,
    private readonly operationsRepo: OperationsRepository,
    private readonly sponsoredTx: SponsoredTransactionService,
    private readonly suiBuilder: SuiTransactionBuilderClient,
  ) {}

  /** One `serialCode` answers as it always did, plus `vouchers[]`; `serialCodes` answers with the list. */
  async prepare(
    organizationId: string,
    request: PrepareVoucherUseRequest | PrepareVoucherUsesRequest,
  ): Promise<PrepareVoucherUseResponse | PrepareVoucherUsesResponse> {
    const { single, serials, orderReference } = readVoucherUseRequest(request);

    let prepared: Prepared;
    try {
      prepared = await this.rewardsRepo.reserveVoucherUse({
        organizationId,
        serialCodes: serials,
        idempotencyKey: request.idempotencyKey,
        ...(orderReference !== undefined ? { orderReference } : {}),
      });
    } catch (error) {
      throw toHttpError(error);
    }

    const { items, operation, isNew } = prepared;
    const vouchers: VoucherUseItem[] = items.map(({ ownership, voucher }) => ({
      voucherOwnershipId: ownership.id,
      voucherId: ownership.voucherId,
      serialCode: ownership.serialCode,
      status: ownership.status,
      voucherTitle: voucher.title,
      discountType: voucher.discountType,
      discountValue: voucher.discountValue,
    }));
    const respond = (digest: string | null, transactionBytes: string | null) => {
      const use: PrepareVoucherUsesResponse = {
        vouchers,
        digest,
        transactionBytes,
        orderReference: orderReference ?? null,
      };
      return single ? { ...vouchers[0], ...use } : use;
    };

    if (operation.status === 'FAILED') {
      throw new ConflictException(
        single
          ? 'This voucher use ended without being used; prepare it again with a new key'
          : 'This use ended without the vouchers being used; prepare it again with a new key',
      );
    }
    if (!['PENDING', 'UNKNOWN'].includes(operation.status)) return respond(null, null);

    if (!isNew) {
      const cachedDigest = await this.redis.get(useIdemKey(organizationId, request.idempotencyKey));
      const cachedRaw = cachedDigest ? await this.redis.get(useKey(cachedDigest)) : null;
      if (cachedDigest && cachedRaw) {
        return respond(cachedDigest, (JSON.parse(cachedRaw) as CachedUse).transactionBytes);
      }
      if (operation.suiTxDigest) {
        // Fresh bytes could not land twice, but they would hide the outcome of the first attempt.
        throw new ConflictException(
          single
            ? `A use of this voucher (${operation.suiTxDigest}) is still being resolved on-chain; try again later`
            : `A use of these vouchers (${operation.suiTxDigest}) is still being resolved on-chain; try again later`,
        );
      }
    }

    const organizationEndUserId = items[0].ownership.organizationCustomerId;
    const beneficiaryAddress = await this.creditsRepo.findBeneficiaryAddress(organizationId, organizationEndUserId);
    const account = await this.creditsRepo.getCreditOwnershipByEndUserId(organizationId, organizationEndUserId);
    if (!beneficiaryAddress || !account?.suiCreditAccountId || items.some(({ voucher }) => !voucher.suiTermsId)) {
      throw new BadRequestException(
        single ? 'This voucher has no on-chain record to use' : 'These vouchers have no on-chain record to use',
      );
    }

    const sponsored = await this.sponsoredTx.previewSponsoredUseVoucher({
      beneficiaryAddress,
      accountId: account.suiCreditAccountId,
      uses: items.map(({ ownership, voucher }) => ({
        termsId: voucher.suiTermsId!,
        reference: new TextEncoder().encode(voucherClaimReference(ownership.id)),
      })),
    });

    const entry: CachedUse = {
      organizationId,
      organizationEndUserId,
      voucherOwnershipIds: items.map(({ ownership }) => ownership.id),
      operationId: operation.id,
      idempotencyKey: request.idempotencyKey,
      transactionBytes: sponsored.transactionBytes,
      orderReference: orderReference ?? null,
    };
    await this.redis.set(useKey(sponsored.digest), JSON.stringify(entry), 'EX', RESERVE_TTL_SECONDS);
    await markWaiting(this.redis, organizationId, beneficiaryAddress, RESERVE_TTL_SECONDS);
    await this.redis.set(
      useIdemKey(organizationId, request.idempotencyKey),
      sponsored.digest,
      'EX',
      RESERVE_TTL_SECONDS,
    );
    return respond(sponsored.digest, sponsored.transactionBytes);
  }

  /**
   * The business cancels a prepared use the customer hasn't signed (role gaps): its vouchers are free
   * at once. Its sponsored bytes are forgotten after the cancel commits.
   */
  async cancel(
    organizationId: string,
    request: CancelVoucherUseRequest,
    by: CancelledBy = 'BUSINESS',
  ): Promise<CancelVoucherUseResponse> {
    if (typeof request?.idempotencyKey !== 'string' || !/^[a-zA-Z0-9:_-]{1,100}$/.test(request.idempotencyKey))
      throw new BadRequestException(
        'idempotencyKey must contain 1-100 letters, numbers, colons, underscores or hyphens',
      );
    await this.rewardsRepo
      .cancelVoucherUse({ organizationId, idempotencyKey: request.idempotencyKey, by })
      .catch(mapHoldCancelError);
    const digest = await this.redis.get(useIdemKey(organizationId, request.idempotencyKey));
    if (digest) await this.redis.del(useKey(digest));
    await this.redis.del(useIdemKey(organizationId, request.idempotencyKey));
    return { idempotencyKey: request.idempotencyKey, status: 'CANCELLED' };
  }

  async finalize(request: FinalizeVoucherUseRequest): Promise<RedeemVoucherResponse | RedeemVouchersResponse> {
    const raw = await this.redis.get(useKey(request.digest));
    if (!raw) throw new NotFoundException('This voucher use was not found or expired; prepare it again');
    const cached = JSON.parse(raw) as CachedUse;
    const single = cached.voucherOwnershipIds.length === 1;

    // Recorded before executing, so a lost answer below is settled by asking the chain about it.
    const operationId = await this.operationsRepo.recordSubmitDigestForCommand({
      tenantId: cached.organizationId,
      idempotencyKey: cached.idempotencyKey,
      suiTxDigest: request.digest,
      expirationEpoch: expirationOf(cached.transactionBytes),
    });
    if (!operationId) {
      await this.redis.del(useKey(request.digest));
      throw new ConflictException('This voucher use is settled or another digest is already being resolved');
    }

    let executed: { digest: string };
    try {
      executed = await this.sponsoredTx.executeSponsoredRedeem({
        digest: request.digest,
        signature: request.signature,
      });
    } catch (error) {
      // A bad signature is retryable with a fixed one; nothing is released.
      throw new BadRequestException(error instanceof Error ? error.message : 'Enoki execute failed');
    }

    const result = await this.suiBuilder.waitForTransaction(executed.digest);
    if (result.status !== 'success') {
      // One transaction: none of its vouchers was used, so all of them are free again.
      await this.rewardsRepo.failVoucherUse({ operationId, voucherOwnershipIds: cached.voucherOwnershipIds });
      await this.operationsRepo.settleFromChain(operationId, 'FAILED', result.errorMessage ?? 'use failed on-chain');
      await this.redis.del(useKey(request.digest));
      throw new BadRequestException(result.errorMessage ?? 'Voucher use failed on-chain');
    }

    const vouchers: RedeemedVoucher[] = [];
    let mismatch = false;
    for (const voucherOwnershipId of cached.voucherOwnershipIds) {
      const confirmed = await this.rewardsRepo.confirmVoucherUse({ voucherOwnershipId, digest: result.digest });
      if (!confirmed) {
        mismatch = true;
        continue;
      }
      const { ownership, voucher } = confirmed;
      vouchers.push({
        voucherOwnershipId: ownership.id,
        voucherId: ownership.voucherId,
        serialCode: ownership.serialCode,
        status: ownership.status,
        redeemedAt: ownership.redeemedAt!.toISOString(),
        voucherTitle: voucher.title,
        discountType: voucher.discountType,
        discountValue: voucher.discountValue,
        blockchainDigest: result.digest,
      });
    }
    await this.operationsRepo.settleFromChain(operationId, 'SUBMITTED');
    await this.redis.del(useKey(request.digest));
    if (mismatch) {
      throw new ConflictException(
        single
          ? 'The chain recorded this use, but the voucher here has another status'
          : 'The chain recorded this use, but a voucher here has another status',
      );
    }

    const use: RedeemVouchersResponse = {
      vouchers,
      blockchainDigest: result.digest,
      orderReference: cached.orderReference ?? null,
    };
    return single ? { ...vouchers[0], ...use } : use;
  }
}

/**
 * Checks a use's request, live or sandbox: one `serialCode` or 1–`MAX_VOUCHERS_PER_USE` distinct
 * `serialCodes`, a key, and an optional printable `orderReference`. Throws 400 otherwise.
 */
export function readVoucherUseRequest(request: PrepareVoucherUseRequest | PrepareVoucherUsesRequest): {
  single: boolean;
  serials: string[];
  orderReference: string | undefined;
} {
  const { serialCode, serialCodes } = request as PrepareRequest;
  if (serialCode !== undefined && serialCodes !== undefined) {
    throw new BadRequestException('Send serialCode or serialCodes, not both');
  }
  const single = serialCodes === undefined;
  let serials: string[];
  if (single) {
    if (typeof serialCode !== 'string' || !SERIAL.test(serialCode)) {
      throw new BadRequestException('serialCode must contain 1-100 letters, numbers, underscores or hyphens');
    }
    serials = [serialCode];
  } else {
    if (
      !Array.isArray(serialCodes) ||
      serialCodes.length < 1 ||
      serialCodes.length > MAX_VOUCHERS_PER_USE ||
      !serialCodes.every((code) => typeof code === 'string' && SERIAL.test(code))
    ) {
      throw new BadRequestException(
        `serialCodes must list 1-${MAX_VOUCHERS_PER_USE} serials of 1-100 letters, numbers, underscores or hyphens`,
      );
    }
    if (new Set(serialCodes).size !== serialCodes.length) {
      throw new BadRequestException('serialCodes must not repeat a serial');
    }
    serials = serialCodes as string[];
  }
  if (typeof request.idempotencyKey !== 'string' || !/^[a-zA-Z0-9:_-]{1,100}$/.test(request.idempotencyKey)) {
    throw new BadRequestException('idempotencyKey must contain 1-100 letters, numbers, colons, underscores or hyphens');
  }
  const { orderReference } = request;
  if (orderReference !== undefined && (typeof orderReference !== 'string' || !ORDER_REFERENCE.test(orderReference))) {
    throw new BadRequestException('orderReference must be 1-100 printable characters');
  }
  return { single, serials, orderReference };
}
