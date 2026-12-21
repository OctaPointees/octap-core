import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { messageWithIntent } from '@mysten/sui/cryptography';
import { TransactionDataBuilder } from '@mysten/sui/transactions';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { blake2b } from '@noble/hashes/blake2.js';
import type { Redis } from 'ioredis';
import type { SignerApproval, SignerSummary } from '@octap/contracts';
import { reserveKey } from '#domain/credits/pos-redemption.service.js';
import { useKey } from '#domain/rewards/voucher-use.service.js';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { IdentityRepository } from '#infra/db/repositories/identity.repository.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { isLocalOrigin } from './sign-in-origins.js';
import { waitingKey } from './signer-waiting.js';

/** What Core keeps with bytes that wait for a signature, as far as the frame needs it. */
interface PendingSignature {
  organizationId?: string;
  transactionBytes?: string;
  /** A POS redemption or a voucher claim. */
  pointsAmount?: number;
  /** A voucher claim. */
  voucherId?: string;
  /** A voucher use. */
  voucherOwnershipIds?: string[];
  /** The command's key, kept with the bytes by the reserve or the use. */
  idempotencyKey?: string;
  /** The hold's transaction (a POS redemption or a voucher claim). */
  loyaltyTransactionId?: string;
}

/** What the customer declined: the hold to give back, as the cancel that gives it back takes it. */
export type DeclinedHold =
  | { kind: 'REDEMPTION'; organizationId: string; transactionId: string }
  | { kind: 'VOUCHER_USE'; organizationId: string; idempotencyKey: string };

/**
 * A claim or use whose vouchers Core can't name in full is not signed: the customer confirms only
 * what Core can describe (review of #274). Not counted against the store: the gap is Core's.
 */
const undescribable = () =>
  new ConflictException('OctaP could not describe this transaction, so it was not signed. Try again.');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** Far above any redemption or voucher use Core sponsors. */
const MAX_TRANSACTION_CHARS = 65_536;
/** Kept a week, so detection (T-L2) can read a store's refusals day by day. */
const REFUSALS_TTL_SECONDS = 8 * 24 * 60 * 60;

/**
 * When a fifth different customer has a refusal counted against a store in one day, System Admins
 * hear of it, once (T-L2). Customers, not refusals: one signed-in customer retrying can't raise it.
 */
export const REFUSALS_ALERT_AT = 5;

/**
 * The customers refused at a store on a day, as a set. A new name: the previous release kept a plain
 * count under `signer:refused:…`, and adding to a set under that name would fail for that day.
 */
export const refusalsKey = (organizationId: string, day: string) => `signer:refused-customers:${organizationId}:${day}`;

/**
 * The Core-hosted signing frame (trust.md §9.3, decided 2026-12-09). It decides which websites may
 * embed an organization's frame, and approves a signature only for a transaction Core built and
 * sponsored for that organization that still waits for the customer: a POS redemption or voucher
 * claim, or a voucher use. Package, functions, objects and gas were all fixed when Core built it.
 * Each approval carries a summary of what the transaction does, which the frame shows the customer
 * before it signs.
 */
@Injectable()
export class SignerService {
  private readonly logger = new Logger(SignerService.name);

  constructor(
    private readonly repo: IdentityRepository,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly operations: OperationsRepository,
  ) {}

  /**
   * The websites that may embed this organization's frame: its own sign-in websites, less any
   * another organization lists too. Empty for an unknown or inactive organization.
   */
  async frameOrigins(organizationId: unknown): Promise<string[]> {
    if (typeof organizationId !== 'string' || !UUID.test(organizationId)) return [];
    const organization = await this.repo.findSignInOrganization(organizationId);
    if (organization?.status !== 'ACTIVE') return [];
    // A developer's own machine (http://localhost:3000) is every organization's to list.
    const websites = organization.signInOrigins.filter((origin) => !isLocalOrigin(origin));
    const shared = await this.repo.findSignInOriginsListedElsewhere(organizationId, websites);
    return organization.signInOrigins.filter((origin) => !shared.has(origin));
  }

  async approve(
    organizationId: unknown,
    transactionBytes: unknown,
    origin?: unknown,
    now = new Date(),
  ): Promise<SignerApproval> {
    if (typeof organizationId !== 'string' || !UUID.test(organizationId))
      throw new BadRequestException('organizationId must be an organization id');
    const { bytes, digest, pending, reserved } = await this.prepared(organizationId, transactionBytes);
    if (!pending) {
      const customer = await this.countsAgainstStore(organizationId, bytes, origin);
      if (customer) await this.countRefusal(organizationId, customer, now);
      this.logger.warn({ organizationId, digest, origin, counted: !!customer }, 'signing frame refused a transaction');
      throw new ForbiddenException('OctaP did not prepare this transaction for this store.');
    }
    const signingDigest = blake2b(messageWithIntent('TransactionData', bytes), { dkLen: 32 });
    const summary = await this.summarize(organizationId, pending, reserved);
    await this.markAsked(organizationId, pending.idempotencyKey);
    return { signingDigest: Buffer.from(signingDigest).toString('base64'), summary };
  }

  /**
   * The customer pressed Cancel in OctaP's box: the hold to give back for these bytes, or null when
   * Core prepared nothing like them for this organization (a 404 for the caller, counted nowhere: a
   * made-up transaction says nothing about the store). The same proof as `approve`: only Core, the
   * store's page and the customer's frame hold the bytes, and the store can cancel already.
   */
  async declined(organizationId: unknown, transactionBytes: unknown): Promise<DeclinedHold | null> {
    const { pending, reserved } = await this.prepared(organizationId, transactionBytes);
    if (!pending) return null;
    const organization = organizationId as string;
    if (reserved)
      return typeof pending.loyaltyTransactionId === 'string'
        ? { kind: 'REDEMPTION', organizationId: organization, transactionId: pending.loyaltyTransactionId }
        : null;
    return typeof pending.idempotencyKey === 'string'
      ? { kind: 'VOUCHER_USE', organizationId: organization, idempotencyKey: pending.idempotencyKey }
      : null;
  }

  /**
   * What Core prepared for these exact bytes and this organization (a POS redemption or voucher claim
   * under `reserveKey`, a voucher use under `useKey`), or `pending: null` when nothing matches.
   */
  private async prepared(
    organizationId: unknown,
    transactionBytes: unknown,
  ): Promise<{ bytes: Buffer; digest: string; pending: PendingSignature | null; reserved: boolean }> {
    if (typeof organizationId !== 'string' || !UUID.test(organizationId))
      throw new BadRequestException('organizationId must be an organization id');
    if (
      typeof transactionBytes !== 'string' ||
      transactionBytes.length > MAX_TRANSACTION_CHARS ||
      !BASE64.test(transactionBytes)
    )
      throw new BadRequestException('transactionBytes must be base64 transaction bytes');
    const bytes = Buffer.from(transactionBytes, 'base64');
    const digest = TransactionDataBuilder.getDigestFromBytes(bytes);
    const reservedRaw = await this.redis.get(reserveKey(digest));
    const raw = reservedRaw ?? (await this.redis.get(useKey(digest)));
    const pending = raw ? (JSON.parse(raw) as PendingSignature) : null;
    const matches =
      pending?.organizationId === organizationId &&
      typeof pending.transactionBytes === 'string' &&
      Buffer.from(pending.transactionBytes, 'base64').equals(bytes);
    return { bytes, digest, pending: matches ? pending : null, reserved: reservedRaw !== null };
  }

  /**
   * The customer is about to see the box: the trace's timeline says when they were asked. A record
   * only, so a failure to write it never stops the customer from confirming.
   */
  private async markAsked(organizationId: string, idempotencyKey: string | undefined): Promise<void> {
    if (typeof idempotencyKey !== 'string') return;
    try {
      await this.operations.markCustomerAsked(organizationId, idempotencyKey);
    } catch (err: unknown) {
      this.logger.warn(
        { organizationId, err: err instanceof Error ? err.message : String(err) },
        'could not record when the customer was asked',
      );
    }
  }

  /**
   * What the customer is about to sign, from what Core keeps with the bytes (a POS redemption or
   * voucher claim under `reserveKey`, a voucher use under `useKey`): the frame shows it and waits for
   * the customer's yes. Nothing here comes from the store's page.
   */
  private async summarize(
    organizationId: string,
    pending: PendingSignature,
    isReservation: boolean,
  ): Promise<SignerSummary> {
    const organizationName = (await this.repo.findSignInOrganization(organizationId))?.name ?? '';
    if (!isReservation) {
      const ownershipIds = Array.isArray(pending.voucherOwnershipIds) ? pending.voucherOwnershipIds : [];
      const vouchers = await this.repo.findVouchersToSign(organizationId, { ownershipIds });
      // Every voucher the use spends, or no signature: the customer sees all of what they confirm.
      if (!ownershipIds.length || vouchers.length !== ownershipIds.length) throw undescribable();
      return { kind: 'VOUCHER_USE', organizationName, pointsAmount: 0, vouchers };
    }
    const pointsAmount = typeof pending.pointsAmount === 'number' ? pending.pointsAmount : 0;
    if (typeof pending.voucherId === 'string') {
      const vouchers = await this.repo.findVouchersToSign(organizationId, { voucherId: pending.voucherId });
      if (vouchers.length !== 1) throw undescribable();
      return { kind: 'VOUCHER_CLAIM', organizationName, pointsAmount, vouchers };
    }
    return { kind: 'POINTS_REDEMPTION', organizationName, pointsAmount, vouchers: [] };
  }

  /**
   * Whether a refusal says something about the store (T5). The approve route is public, so a
   * refusal counts only when the frame asked from one of the store's own websites and Core has a
   * transaction waiting for that same customer there: the store's page had the customer sign
   * something else. A made-up transaction for a made-up customer counts against nobody. Returns
   * that customer's address when it counts, else null.
   */
  private async countsAgainstStore(organizationId: string, bytes: Buffer, origin: unknown): Promise<string | null> {
    if (typeof origin !== 'string') return null;
    let sender: string | null | undefined;
    try {
      sender = TransactionDataBuilder.fromBytes(bytes).sender;
    } catch {
      return null;
    }
    if (!sender) return null;
    if (!(await this.redis.exists(waitingKey(organizationId, sender)))) return null;
    return (await this.frameOrigins(organizationId)).includes(origin) ? normalizeSuiAddress(sender) : null;
  }

  /**
   * Counted per organization and day as a set of customers; the customer that makes it five tells
   * System Admins, once that day.
   */
  private async countRefusal(organizationId: string, customer: string, now: Date) {
    const day = now.toISOString().slice(0, 10);
    const key = refusalsKey(organizationId, day);
    const [[, added], [, customers]] = (await this.redis
      .multi()
      .sadd(key, customer)
      .scard(key)
      .expire(key, REFUSALS_TTL_SECONDS)
      .exec()) as [[Error | null, number], [Error | null, number], unknown];
    if (added === 1 && customers === REFUSALS_ALERT_AT)
      await this.repo.recordSignerRefusedRepeatedly(organizationId, { day, customers });
  }
}
