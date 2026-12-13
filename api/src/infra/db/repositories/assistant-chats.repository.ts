import { Injectable } from '@nestjs/common';
import { and, count, desc, eq, lt, or, sql } from 'drizzle-orm';
import type { DrizzleDb } from '../postgres.provider.js';
import { assistantChats as chats } from '../schema/assistant-chats.schema.js';
import { withTenant } from '../rls.js';

export type AssistantChatRow = typeof chats.$inferSelect;

/** Whose chats: every read and write filters by both. */
export interface ChatOwner {
  organizationId: string;
  userId: string;
}

/** A chat's details, already validated by `AssistantChatsService`. */
export interface ChatDetails {
  title: string;
  archived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Where a page of the list ends: the last chat's `updatedAt` and id. */
export interface ChatCursor {
  updatedAt: Date;
  chatId: string;
}

/** Why a splice of turns was refused. */
export type SpliceRefusal = 'missing' | 'gap' | 'too_many' | 'too_large';

const summary = {
  chatId: chats.chatId,
  title: chats.title,
  archived: chats.archived,
  createdAt: chats.createdAt,
  updatedAt: chats.updatedAt,
  turnCount: chats.turnCount,
};

/**
 * One user's assistant chats in one organization, under that organization's RLS context. Each method
 * joins the caller's transaction, the one `ConsoleOrganizationsRepository.withAccess` opened after
 * checking the user is still a member.
 */
@Injectable()
export class AssistantChatsRepository {
  /** Newest first, then by id, so a page never splits two chats asked at the same millisecond. */
  async page(tx: DrizzleDb, owner: ChatOwner, limit: number, cursor?: ChatCursor) {
    return withTenant(tx, owner.organizationId, async (db) => {
      const rows = await db
        .select(summary)
        .from(chats)
        .where(
          and(
            this.of(owner),
            cursor
              ? or(
                  lt(chats.updatedAt, cursor.updatedAt),
                  and(eq(chats.updatedAt, cursor.updatedAt), lt(chats.chatId, cursor.chatId)),
                )
              : undefined,
          ),
        )
        .orderBy(desc(chats.updatedAt), desc(chats.chatId))
        .limit(limit + 1);
      const more = rows.length > limit;
      if (more) rows.pop();
      const last = rows.at(-1);
      return { rows, next: more && last ? { updatedAt: last.updatedAt, chatId: last.chatId } : null };
    });
  }

  async get(tx: DrizzleDb, owner: ChatOwner, chatId: string): Promise<AssistantChatRow | undefined> {
    return withTenant(tx, owner.organizationId, async (db) => {
      const [row] = await db
        .select()
        .from(chats)
        .where(and(this.of(owner), eq(chats.chatId, chatId)));
      return row;
    });
  }

  /**
   * Saves a chat's details, making the chat with no turns when it is new; `createdAt` is kept from
   * the first save. `'full'` when it is new and the user already has `maxChats`: checked under a lock
   * on the user's chats in the organization, so two new chats at once can't both pass.
   */
  async saveDetails(tx: DrizzleDb, owner: ChatOwner, chatId: string, details: ChatDetails, maxChats: number) {
    return withTenant(tx, owner.organizationId, async (db) => {
      await db.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`assistant_chats:${owner.organizationId}:${owner.userId}`}))`,
      );
      const [existing] = await db
        .select({ chatId: chats.chatId })
        .from(chats)
        .where(and(this.of(owner), eq(chats.chatId, chatId)));
      if (!existing) {
        const [{ total }] = await db.select({ total: count() }).from(chats).where(this.of(owner));
        if (total >= maxChats) return 'full' as const;
      }
      const savedAt = new Date();
      const [row] = await db
        .insert(chats)
        .values({ ...owner, chatId, ...details, turns: [], turnCount: 0, savedAt })
        .onConflictDoUpdate({
          target: [chats.organizationId, chats.userId, chats.chatId],
          set: {
            title: details.title,
            archived: details.archived,
            updatedAt: details.updatedAt,
            savedAt,
          },
        })
        .returning(summary);
      return row;
    });
  }

  /**
   * Replaces the chat's turns from `from` on with `turns`. Refused when there is no such chat, when
   * `from` is past its end (`gap`), or when the result would hold more than `maxTurns` turns or more
   * than `maxBytes` of JSON. The row is locked while it is read and written.
   */
  async spliceTurns(
    tx: DrizzleDb,
    owner: ChatOwner,
    chatId: string,
    from: number,
    turns: unknown[],
    limits: { maxTurns: number; maxBytes: number },
  ) {
    return withTenant(tx, owner.organizationId, async (db) => {
      const [row] = await db
        .select({ turns: chats.turns })
        .from(chats)
        .where(and(this.of(owner), eq(chats.chatId, chatId)))
        .for('update');
      if (!row) return 'missing' as const;
      if (from > row.turns.length) return 'gap' as const;
      const next = [...row.turns.slice(0, from), ...turns];
      if (next.length > limits.maxTurns) return 'too_many' as const;
      if (Buffer.byteLength(JSON.stringify(next)) > limits.maxBytes) return 'too_large' as const;
      const [saved] = await db
        .update(chats)
        .set({ turns: next, turnCount: next.length, savedAt: new Date() })
        .where(and(this.of(owner), eq(chats.chatId, chatId)))
        .returning(summary);
      return saved;
    });
  }

  /** True when there was such a chat. */
  async remove(tx: DrizzleDb, owner: ChatOwner, chatId: string): Promise<boolean> {
    return withTenant(tx, owner.organizationId, async (db) => {
      const deleted = await db
        .delete(chats)
        .where(and(this.of(owner), eq(chats.chatId, chatId)))
        .returning({ chatId: chats.chatId });
      return deleted.length > 0;
    });
  }

  private of(owner: ChatOwner) {
    return and(eq(chats.organizationId, owner.organizationId), eq(chats.userId, owner.userId));
  }
}
