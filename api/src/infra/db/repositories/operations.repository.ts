import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { operations } from '../schema/operations.schema.js';

/**
 * `confirmed_at` for a command becoming SUBMITTED: now, unless it already has one. Set once and
 * never moved, so sealed evidence that files the command under it never changes (OCT-77).
 */
export const firstConfirmation = sql`coalesce(${operations.confirmedAt}, now())`;

/**
 * The total `amount` of a tenant's commands of this type that have not FAILED: queued, running,
 * applied, and UNKNOWN ones, which may have reached the chain. Pass a `tx` to read inside its locks.
 */
export async function sumUnfailedAmounts(db: DrizzleDb, tenantId: string, commandType: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum((${operations.payload} ->> 'amount')::bigint), 0)` })
    .from(operations)
    .where(
      and(eq(operations.tenantId, tenantId), eq(operations.commandType, commandType), ne(operations.status, 'FAILED')),
    );
  return Number(row.total);
}

/** Thrown by `acceptCommand` when an idempotency key is reused with a different payload. */
export class OperationPayloadConflictError extends Error {
  constructor(idempotencyKey: string) {
    super(`Idempotency key "${idempotencyKey}" was already used with a different payload`);
    this.name = 'OperationPayloadConflictError';
  }
}

/** JSON with object keys sorted at every level, so the same logical payload always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function hashPayload(payload: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

/** Runs simultaneous retries of one idempotency key one at a time, until the transaction ends. */
export async function lockIdempotencyKey(tx: DrizzleDb, tenantId: string, idempotencyKey: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${tenantId + ':' + idempotencyKey}, 0))`);
}

/**
 * Durable-command acceptance, usable by any feature's repository inside its own transaction —
 * not a repository method, because it must run on the caller's `tx` (same transaction as the
 * business write it's paired with), never open its own. Today's only caller is
 * `CreditsRepository.recordEarnTransaction`; a future feature (e.g. OCT-55's redeem) reuses this
 * instead of hand-rolling its own `operations` insert.
 *
 * Same idempotency key + same payload -> returns the existing operation (`isNew: false`).
 * Same idempotency key + a *different* payload -> throws `OperationPayloadConflictError`.
 * Unseen idempotency key -> inserts a new PENDING operation (`isNew: true`).
 *
 * Take `lockIdempotencyKey` on the same `tx` first: without it, two requests under one key at once
 * both see no operation, and the second insert fails the unique index instead of replaying.
 *
 * `intent` is what gets compared, for a `payload` that also holds generated values such as row ids.
 */
export async function acceptCommand(
  tx: DrizzleDb,
  params: {
    tenantId: string;
    idempotencyKey: string;
    commandType: string;
    payload: Record<string, unknown>;
    intent?: Record<string, unknown>;
  },
): Promise<{ operation: typeof operations.$inferSelect; isNew: boolean }> {
  const payloadHash = hashPayload(params.intent ?? params.payload);
  const existing = await tx.query.operations.findFirst({
    where: and(eq(operations.tenantId, params.tenantId), eq(operations.idempotencyKey, params.idempotencyKey)),
  });

  if (existing) {
    if (existing.payloadHash === null) {
      // Accepted before payload hashes existed: nothing to compare against, so adopt this one.
      const [adopted] = await tx
        .update(operations)
        .set({ payloadHash, updatedAt: new Date() })
        .where(eq(operations.id, existing.id))
        .returning();
      return { operation: adopted, isNew: false };
    }
    if (existing.payloadHash !== payloadHash) {
      throw new OperationPayloadConflictError(params.idempotencyKey);
    }
    return { operation: existing, isNew: false };
  }

  const [created] = await tx
    .insert(operations)
    .values({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      commandType: params.commandType,
      status: 'PENDING',
      payload: params.payload,
      payloadHash,
    })
    .returning();
  return { operation: created, isNew: true };
}

/**
 * Minimal slice of the "operations" durable-command concern needed to dispatch an already-
 * accepted command to Sui. `domain/operations` (dedup, outbox replay, UNKNOWN recovery) in
 * docs/roadmap.md is the full feature; this repository only claims/resolves rows that
 * `CreditsRepository` already enqueued inside the same transaction as their PG command write.
 */
@Injectable()
export class OperationsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Claims up to `limit` PENDING rows of the given command types by flipping them to PROCESSING
   * one at a time with a conditional update, so two worker instances racing on the same row only
   * ever have one succeed. (A single `UPDATE ... RETURNING` with `SKIP LOCKED` would claim a
   * batch in one round-trip instead of N+1; fine for today's single worker, worth revisiting
   * before running more than one worker instance.)
   */
  listRecent(tenantId: string, commandType: string, limit: number) {
    return this.db.query.operations.findMany({
      where: and(eq(operations.tenantId, tenantId), eq(operations.commandType, commandType)),
      orderBy: [desc(operations.createdAt)],
      limit,
    });
  }

  /** The total `amount` of a tenant's commands of this type that were applied. */
  async sumAppliedAmounts(tenantId: string, commandType: string): Promise<number> {
    const [row] = await this.db
      .select({ total: sql<string>`coalesce(sum((${operations.payload} ->> 'amount')::bigint), 0)` })
      .from(operations)
      .where(
        and(
          eq(operations.tenantId, tenantId),
          eq(operations.commandType, commandType),
          eq(operations.status, 'SUBMITTED'),
        ),
      );
    return Number(row.total);
  }

  sumUnfailedAmounts(tenantId: string, commandType: string): Promise<number> {
    return sumUnfailedAmounts(this.db, tenantId, commandType);
  }

  async claimNextPending(commandTypes: string[], limit = 5) {
    const candidates = await this.db.query.operations.findMany({
      where: and(eq(operations.status, 'PENDING'), inArray(operations.commandType, commandTypes)),
      orderBy: [asc(operations.createdAt)],
      limit,
    });

    const claimed: (typeof operations.$inferSelect)[] = [];
    for (const candidate of candidates) {
      const [row] = await this.db
        .update(operations)
        .set({ status: 'PROCESSING', updatedAt: new Date() })
        .where(and(eq(operations.id, candidate.id), eq(operations.status, 'PENDING')))
        .returning();
      if (row) {
        claimed.push(row);
      }
    }
    return claimed;
  }

  /**
   * Records the digest of a transaction about to be sent, before it is sent: from here on an
   * outcome-unknown submit can be resolved by asking the chain about exactly this digest
   * (`ChainOutcomeReconciler`). Settled rows (SUBMITTED/FAILED) are left alone.
   */
  /**
   * The chain-submit worker records the digest of a command it claimed, before sending. Only while
   * it is still `PROCESSING`: false once it was swept to UNKNOWN or settled (the reconciler failed
   * it, the indexer confirmed it), and the caller must not send then, or a write the books call
   * failed could still land on the chain.
   */
  async recordSubmitDigest(id: string, suiTxDigest: string, expirationEpoch: bigint | null): Promise<boolean> {
    const rows = await this.db
      .update(operations)
      .set({
        suiTxDigest,
        suiTxExpirationEpoch: expirationEpoch,
        digestRecordedAt: sql`coalesce(${operations.digestRecordedAt}, ${new Date().toISOString()}::timestamptz)`,
        updatedAt: new Date(),
      })
      .where(and(eq(operations.id, id), eq(operations.status, 'PROCESSING')))
      .returning({ id: operations.id });
    return rows.length > 0;
  }

  /**
   * `recordSubmitDigest` for a command known by its idempotency key rather than its id. Returns the
   * operation's id, or null if it was already settled.
   */
  async recordSubmitDigestForCommand(params: {
    tenantId: string;
    idempotencyKey: string;
    suiTxDigest: string;
    expirationEpoch: bigint | null;
  }): Promise<string | null> {
    const rows = await this.db
      .update(operations)
      .set({
        suiTxDigest: params.suiTxDigest,
        suiTxExpirationEpoch: params.expirationEpoch,
        digestRecordedAt: sql`coalesce(${operations.digestRecordedAt}, ${new Date().toISOString()}::timestamptz)`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(operations.tenantId, params.tenantId),
          eq(operations.idempotencyKey, params.idempotencyKey),
          inArray(operations.status, ['PENDING', 'PROCESSING', 'UNKNOWN']),
          or(isNull(operations.suiTxDigest), eq(operations.suiTxDigest, params.suiTxDigest)),
        ),
      )
      .returning({ id: operations.id });
    return rows[0]?.id ?? null;
  }

  /**
   * Commands whose chain outcome nobody has learned, untouched for `olderThanMs`, oldest first:
   * UNKNOWN chain-submit earns, and POS redemptions whose finalize recorded a digest but never
   * settled (`executeSponsoredRedeem` or the wait after it threw). A customer redeem with no digest
   * was never finalized, so there is nothing on-chain to ask about: an unsigned hold of
   * `abandonedUnsignedCommandTypes` (a checkout redemption, a paid claim, a voucher use) is listed
   * once it is old enough to be abandoned, to be released.
   */
  async listUnresolvedChainOutcomes(params: {
    /** Worker-signed commands: only an UNKNOWN one needs settling (earn, reversal). */
    unknownCommandTypes: string[];
    /** Customer-signed redeems: listed once their finalize recorded a digest. */
    customerRedeemCommandTypes: string[];
    /** The customer-signed commands released here once unsigned past `abandonedAfterMs`. */
    abandonedUnsignedCommandTypes: string[];
    abandonedAfterMs: number;
    olderThanMs: number;
    limit: number;
  }) {
    const cutoff = new Date(Date.now() - params.olderThanMs);
    return this.db.query.operations.findMany({
      where: and(
        lt(operations.updatedAt, cutoff),
        or(
          and(inArray(operations.commandType, params.unknownCommandTypes), eq(operations.status, 'UNKNOWN')),
          and(
            inArray(operations.commandType, params.customerRedeemCommandTypes),
            inArray(operations.status, ['PENDING', 'UNKNOWN']),
            or(
              isNotNull(operations.suiTxDigest),
              and(
                inArray(operations.commandType, params.abandonedUnsignedCommandTypes),
                lt(operations.updatedAt, new Date(Date.now() - params.abandonedAfterMs)),
              ),
            ),
          ),
        ),
      ),
      orderBy: [asc(operations.updatedAt)],
      limit: params.limit,
    });
  }

  /**
   * Settles a command from its chain outcome, unless someone else (the indexer, the synchronous
   * path) already did. Returns whether this call settled it.
   */
  async settleFromChain(id: string, status: 'SUBMITTED' | 'FAILED', errorMessage?: string): Promise<boolean> {
    const rows = await this.db
      .update(operations)
      .set({
        status,
        ...(errorMessage ? { errorMessage } : {}),
        ...(status === 'SUBMITTED' ? { confirmedAt: firstConfirmation } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(operations.id, id), inArray(operations.status, ['PENDING', 'UNKNOWN'])))
      .returning({ id: operations.id });
    return rows.length > 0;
  }

  /** Pushes a still-undecidable command to the back of `listUnresolvedChainOutcomes`' queue. */
  async touch(id: string) {
    await this.db.update(operations).set({ updatedAt: new Date() }).where(eq(operations.id, id));
  }

  async markSubmitted(id: string, suiTxDigest: string) {
    await this.db
      .update(operations)
      .set({ status: 'SUBMITTED', suiTxDigest, confirmedAt: firstConfirmation, updatedAt: new Date() })
      .where(eq(operations.id, id));
  }

  /**
   * `domain/indexer`'s counterpart to `markSubmitted`: the chain itself showed this command's
   * effect landed, so any still-unresolved state (PENDING, PROCESSING, or UNKNOWN after a crash)
   * becomes SUBMITTED. Moving a PENDING row also stops the chain-submit worker from ever claiming
   * and resubmitting it. Terminal rows (SUBMITTED/FAILED) are left alone. A digest first learned
   * here is recorded now, so the trace's timeline still shows the write was sent or signed.
   */
  async markSubmittedFromChain(
    params: { tenantId: string; idempotencyKey: string; suiTxDigest: string },
    db: DrizzleDb = this.db,
  ) {
    await db
      .update(operations)
      .set({
        status: 'SUBMITTED',
        suiTxDigest: params.suiTxDigest,
        confirmedAt: firstConfirmation,
        digestRecordedAt: sql`coalesce(${operations.digestRecordedAt}, ${new Date().toISOString()}::timestamptz)`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(operations.tenantId, params.tenantId),
          eq(operations.idempotencyKey, params.idempotencyKey),
          inArray(operations.status, ['PENDING', 'PROCESSING', 'UNKNOWN']),
        ),
      );
  }

  /**
   * The chain outcome is landed-but-unrecorded (`suiTxDigest` known) or simply unknown (no digest);
   * either way `domain/indexer` resolves it if the effect shows up on-chain.
   */
  /** Returns false when the row had already left PROCESSING (e.g. the indexer settled it first). */
  async markUnknown(id: string, errorMessage: string, suiTxDigest?: string): Promise<boolean> {
    const rows = await this.db
      .update(operations)
      .set({ status: 'UNKNOWN', errorMessage, ...(suiTxDigest ? { suiTxDigest } : {}), updatedAt: new Date() })
      .where(and(eq(operations.id, id), eq(operations.status, 'PROCESSING')))
      .returning({ id: operations.id });
    return rows.length > 0;
  }

  async markFailed(id: string, errorMessage: string) {
    await this.db
      .update(operations)
      .set({ status: 'FAILED', errorMessage, updatedAt: new Date() })
      .where(eq(operations.id, id));
  }

  /**
   * The customer was shown this command in OctaP's confirmation box: stamps `customerAskedAt` the
   * first time, for the trace's timeline. Leaves `updatedAt` alone (the hold's age and its release
   * read it). False when no unsettled command has that key.
   */
  async markCustomerAsked(tenantId: string, idempotencyKey: string): Promise<boolean> {
    // Scoped by tenant like `recordSubmitDigestForCommand`, its neighbour on the same row.
    const rows = await this.db
      .update(operations)
      .set({ customerAskedAt: sql`coalesce(${operations.customerAskedAt}, ${new Date().toISOString()}::timestamptz)` })
      .where(
        and(
          eq(operations.tenantId, tenantId),
          eq(operations.idempotencyKey, idempotencyKey),
          eq(operations.status, 'PENDING'),
        ),
      )
      .returning({ id: operations.id });
    return rows.length > 0;
  }

  /**
   * Flips PROCESSING rows untouched for longer than `olderThanMs` to UNKNOWN: a worker claimed
   * them, then died before calling `markSubmitted`/`markFailed`, so whether the chain effect
   * happened was never learned. Never auto-retried from here — blindly resubmitting could create
   * a second business effect, which is exactly what durable commands exist to prevent. Runs at
   * worker startup, so a crashed previous instance's rows are surfaced, and then every reconcile
   * tick, so a row left behind while the worker kept running (a lost write, a restart faster than
   * the threshold) doesn't wait for the next start.
   *
   * Scoped to `commandTypes` like `claimNextPending`: each worker only sweeps its own commands,
   * with its own threshold, never another worker's still-running ones. `exceptIds` are the ones
   * this worker is carrying right now: however long one takes, it is never flipped under it.
   */
  async recoverStaleProcessing(
    commandTypes: string[],
    olderThanMs: number,
    exceptIds: readonly string[] = [],
  ): Promise<(typeof operations.$inferSelect)[]> {
    const cutoff = new Date(Date.now() - olderThanMs);
    return this.db
      .update(operations)
      .set({ status: 'UNKNOWN', updatedAt: new Date() })
      .where(
        and(
          eq(operations.status, 'PROCESSING'),
          inArray(operations.commandType, commandTypes),
          lt(operations.updatedAt, cutoff),
          exceptIds.length ? notInArray(operations.id, [...exceptIds]) : undefined,
        ),
      )
      .returning();
  }
}
