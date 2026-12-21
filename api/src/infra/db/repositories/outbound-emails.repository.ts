import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, lte, or, sql } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { outboundEmails } from '../schema/outbound-emails.schema.js';

type DrizzleTx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

export type OutboundEmailRow = typeof outboundEmails.$inferSelect;
export type OutboundEmailStatus = OutboundEmailRow['status'];

export interface NewOutboundEmail {
  id: string;
  organizationId?: string | null;
  invitationId?: string | null;
  toAddress: string;
  subject: string;
  sealedText: string;
  sealedHtml?: string | null;
}

/**
 * `m***@example.com`: once an email is sent or given up, its address is no longer needed, only enough
 * of it to tell which inbox it was for.
 */
const maskedAddress = sql`left(${outboundEmails.toAddress}, 1) || '***' || substring(${outboundEmails.toAddress} from position('@' in ${outboundEmails.toAddress}))`;

/** Queues an email in the caller's transaction, so it exists exactly when what it is about does. */
export async function queueEmail(tx: DrizzleTx, email: NewOutboundEmail): Promise<void> {
  await tx.insert(outboundEmails).values(email);
}

/** Drops an invitation's emails not yet sent: their link stopped working (a new one, or revoked). */
export async function dropUnsentInvitationEmails(tx: DrizzleTx, invitationId: string): Promise<void> {
  await tx
    .delete(outboundEmails)
    .where(and(eq(outboundEmails.invitationId, invitationId), inArray(outboundEmails.status, ['PENDING', 'FAILED'])));
}

/**
 * The email queue. A row is claimed (`SENDING`, one more attempt) before it is sent, so the API's
 * immediate try and the worker never send it twice; a claim older than `staleBefore` (a process
 * that died mid-send) is taken again.
 */
@Injectable()
export class OutboundEmailsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** Claims one queued email to send it now; null when it isn't waiting (sent, sending, gone). */
  async claim(id: string, now: Date): Promise<OutboundEmailRow | null> {
    const [row] = await this.db
      .update(outboundEmails)
      .set({ status: 'SENDING', attempts: sql`${outboundEmails.attempts} + 1`, updatedAt: now })
      .where(and(eq(outboundEmails.id, id), eq(outboundEmails.status, 'PENDING')))
      .returning();
    return row ?? null;
  }

  /** Claims up to `limit` emails that are due, oldest first, skipping rows another sender holds. */
  async claimDue(now: Date, staleBefore: Date, limit: number): Promise<OutboundEmailRow[]> {
    return this.db.transaction(async (tx) => {
      const due = await tx
        .select({ id: outboundEmails.id })
        .from(outboundEmails)
        .where(
          or(
            and(eq(outboundEmails.status, 'PENDING'), lte(outboundEmails.nextAttemptAt, now)),
            and(eq(outboundEmails.status, 'SENDING'), lte(outboundEmails.updatedAt, staleBefore)),
          ),
        )
        .orderBy(outboundEmails.nextAttemptAt)
        .limit(limit)
        .for('update', { skipLocked: true });
      if (due.length === 0) return [];
      return tx
        .update(outboundEmails)
        .set({ status: 'SENDING', attempts: sql`${outboundEmails.attempts} + 1`, updatedAt: now })
        .where(
          inArray(
            outboundEmails.id,
            due.map((row) => row.id),
          ),
        )
        .returning();
    });
  }

  async markSent(id: string, now: Date): Promise<void> {
    await this.db
      .update(outboundEmails)
      .set({
        status: 'SENT',
        sealedText: null,
        sealedHtml: null,
        sentAt: now,
        lastError: null,
        toAddress: maskedAddress,
        updatedAt: now,
      })
      .where(eq(outboundEmails.id, id));
  }

  /**
   * A failed try: due again at `retryAt`, or given up (`FAILED`, text cleared, address masked) when it
   * is null. `error` is the SMTP code only (`smtpReason`), never the server's text.
   */
  async markFailed(id: string, error: string, retryAt: Date | null, now: Date): Promise<OutboundEmailStatus> {
    const status = retryAt ? 'PENDING' : 'FAILED';
    await this.db
      .update(outboundEmails)
      .set({
        status,
        lastError: error.slice(0, 500),
        updatedAt: now,
        ...(retryAt ? { nextAttemptAt: retryAt } : { sealedText: null, sealedHtml: null, toAddress: maskedAddress }),
      })
      .where(eq(outboundEmails.id, id));
    return status;
  }

  /** The latest email of each invitation, for the invitation list. */
  async latestForInvitations(invitationIds: string[]): Promise<Map<string, OutboundEmailStatus>> {
    if (invitationIds.length === 0) return new Map();
    const rows = await this.db
      .selectDistinctOn([outboundEmails.invitationId], {
        invitationId: outboundEmails.invitationId,
        status: outboundEmails.status,
      })
      .from(outboundEmails)
      .where(inArray(outboundEmails.invitationId, invitationIds))
      .orderBy(outboundEmails.invitationId, desc(outboundEmails.createdAt));
    return new Map(rows.map((row) => [row.invitationId!, row.status]));
  }
}
