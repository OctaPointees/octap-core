import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { OneTimeCodeChannel } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { oneTimeCodes, testMessages } from '../schema/one-time-codes.schema.js';

export interface NewOneTimeCode {
  channel: OneTimeCodeChannel;
  destination: string;
  purpose: string;
  codeHash: string;
  expiresAt: Date;
}

/**
 * The test message kept with a code: the text and the plain code. `emailed`: the code was really
 * emailed and this is a copy (off mainnet only).
 */
export interface TestDelivery {
  body: string;
  code: string;
  emailed?: boolean;
}

export type OneTimeCodeRow = typeof oneTimeCodes.$inferSelect;

export interface TestMessageRow {
  id: string;
  body: string;
  code: string;
  emailed: boolean;
  createdAt: Date;
  oneTimeCode: OneTimeCodeRow;
}

/** Where a page of test messages starts: the last row of the previous one. */
export interface TestMessageCursor {
  createdAt: Date;
  id: string;
}

/** The code checked by `verify`, and what came of it. */
export type VerifyOutcome = 'USED' | 'WRONG' | 'NO_CODE';

/**
 * One-time codes and test messages (OCT-423). Platform-wide tables, read and written as the
 * connection owner: they have no tenant policy.
 */
@Injectable()
export class OneTimeCodesRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Records a new code and, with mock delivery, its test message, in one transaction. Any earlier
   * code still open for the same channel, destination and purpose is replaced, so only the latest
   * works.
   */
  async issue(code: NewOneTimeCode, now: Date, testDelivery: TestDelivery | null): Promise<OneTimeCodeRow> {
    return this.db.transaction(async (tx) => {
      await tx
        .update(oneTimeCodes)
        .set({ replacedAt: now })
        .where(and(sameTarget(code), isNull(oneTimeCodes.consumedAt), isNull(oneTimeCodes.replacedAt)));
      const [row] = await tx.insert(oneTimeCodes).values(code).returning();
      if (testDelivery) await tx.insert(testMessages).values({ oneTimeCodeId: row.id, ...testDelivery });
      return row;
    });
  }

  /** Deletes a code that could not be sent, with its test message. */
  async discard(id: string): Promise<void> {
    await this.db.delete(oneTimeCodes).where(eq(oneTimeCodes.id, id));
  }

  /**
   * Checks a code against the open one for this channel, destination and purpose: not used, not
   * replaced, not expired and under `maxAttempts` wrong tries. The row is locked, so two checks at
   * once can't both use it or both escape a wrong try. `matches` compares the stored hash.
   */
  async verify(
    target: Pick<NewOneTimeCode, 'channel' | 'destination' | 'purpose'>,
    now: Date,
    maxAttempts: number,
    matches: (codeHash: string) => boolean,
  ): Promise<VerifyOutcome> {
    return this.db.transaction(async (tx) => {
      const [open] = await tx
        .select()
        .from(oneTimeCodes)
        .where(
          and(
            sameTarget(target),
            isNull(oneTimeCodes.consumedAt),
            isNull(oneTimeCodes.replacedAt),
            gt(oneTimeCodes.expiresAt, now),
            lt(oneTimeCodes.attempts, maxAttempts),
          ),
        )
        .orderBy(desc(oneTimeCodes.createdAt))
        .limit(1)
        .for('update');
      if (!open) return 'NO_CODE';
      if (matches(open.codeHash)) {
        await tx.update(oneTimeCodes).set({ consumedAt: now }).where(eq(oneTimeCodes.id, open.id));
        return 'USED';
      }
      await tx
        .update(oneTimeCodes)
        .set({ attempts: sql`${oneTimeCodes.attempts} + 1` })
        .where(eq(oneTimeCodes.id, open.id));
      return 'WRONG';
    });
  }

  /** Test messages, newest first, with their code's state; `limit` rows after `cursor`. */
  async listTestMessages(
    filter: { channel?: OneTimeCodeChannel; destination?: string },
    cursor: TestMessageCursor | null,
    limit: number,
  ): Promise<TestMessageRow[]> {
    const rows = await this.db
      .select({
        id: testMessages.id,
        body: testMessages.body,
        code: testMessages.code,
        emailed: testMessages.emailed,
        createdAt: testMessages.createdAt,
        oneTimeCode: oneTimeCodes,
      })
      .from(testMessages)
      .innerJoin(oneTimeCodes, eq(oneTimeCodes.id, testMessages.oneTimeCodeId))
      .where(
        and(
          filter.channel ? eq(oneTimeCodes.channel, filter.channel) : undefined,
          filter.destination ? eq(oneTimeCodes.destination, filter.destination) : undefined,
          cursor
            ? or(
                lt(testMessages.createdAt, cursor.createdAt),
                and(eq(testMessages.createdAt, cursor.createdAt), lt(testMessages.id, cursor.id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(testMessages.createdAt), desc(testMessages.id))
      .limit(limit);
    return rows;
  }

  /** Deletes codes sent before `before`, their test messages with them, at most `limit` a call. */
  async deleteSentBefore(before: Date, limit: number): Promise<number> {
    const doomed = this.db
      .select({ id: oneTimeCodes.id })
      .from(oneTimeCodes)
      .where(lt(oneTimeCodes.createdAt, before))
      .limit(limit);
    const deleted = await this.db
      .delete(oneTimeCodes)
      .where(inArray(oneTimeCodes.id, doomed))
      .returning({ id: oneTimeCodes.id });
    return deleted.length;
  }
}

const sameTarget = (target: Pick<NewOneTimeCode, 'channel' | 'destination' | 'purpose'>) =>
  and(
    eq(oneTimeCodes.channel, target.channel),
    eq(oneTimeCodes.destination, target.destination),
    eq(oneTimeCodes.purpose, target.purpose),
  );
