/**
 * The dashboard assistant's saved chats. Each user's chats in an organization are theirs alone: no
 * Owner, teammate or platform route reads them. The console keeps a chat here as it goes (its title,
 * whether it is archived, and its turns), so it follows the user to another browser.
 *
 * Under `/v1/console/organizations/{organizationId}/assistant/chats`, for any member of the
 * organization; a user who leaves it can no longer read the chats they had there.
 *
 * The turns are the console's own record of the chat, kept as sent: Core checks their shape and size,
 * not their meaning. What the model is asked is still the `history` a message sends.
 */

export const ASSISTANT_CHAT_MAX_TITLE_CHARS = 120;
export const ASSISTANT_CHAT_MAX_TURNS = 400;
/** The turns of one chat, as JSON. */
export const ASSISTANT_CHAT_MAX_BYTES = 1_000_000;
/** Chats one user may keep in one organization; deleting one makes room. */
export const ASSISTANT_CHAT_MAX_CHATS = 500;
/** The most chats one page of the list holds, and the default. */
export const ASSISTANT_CHAT_PAGE_SIZE = 100;

/** One turn as the console records it. Fields other than `role` and `text` are the console's own. */
export interface AssistantChatTurn {
  role: 'user' | 'assistant';
  text: string;
  /** The tools an answer read with, as the console shows them. */
  tools?: unknown[];
  /** Changes an answer prepared, and what became of each, as the console shows them. */
  confirmations?: unknown[];
  /** Epoch ms, as the console records them. */
  at?: number;
  startedAt?: number;
  durationMs?: number;
}

/** A chat as the list gives it, without its turns. Times are ISO 8601. */
export interface AssistantChatSummary {
  id: string;
  title: string;
  archived: boolean;
  createdAt: string;
  /** When a question was last asked in it, as the console says: the list is newest first. */
  updatedAt: string;
  turnCount: number;
}

export interface AssistantChat extends AssistantChatSummary {
  turns: AssistantChatTurn[];
}

/** `limit` 1–100 (default 100), `cursor` from the last page's `nextCursor`. Archived chats included. */
export interface AssistantChatListQuery {
  limit?: number;
  cursor?: string;
}

export interface AssistantChatPage {
  items: AssistantChatSummary[];
  nextCursor: string | null;
}

/**
 * `PUT .../assistant/chats/{chatId}`: saves a chat's details, making it (with no turns) when it is new.
 * The console picks the id (a UUID). `createdAt` is kept from the first save.
 */
export interface AssistantChatInput {
  title: string;
  archived?: boolean;
  /** ISO 8601 with an offset or Z, not in the future. */
  createdAt: string;
  updatedAt: string;
}

/**
 * `PUT .../assistant/chats/{chatId}/turns`: replaces the chat's turns from index `from` on with
 * `turns`, so the console sends only what changed: `from` at most the number of turns the chat has.
 * A long chat goes in several requests, each starting where the last ended, as one request's body is
 * limited to 100 kB.
 */
export interface AssistantChatTurnsInput {
  from: number;
  turns: AssistantChatTurn[];
}

/** `DELETE .../assistant/chats/{chatId}`: `deleted` is false when there was no such chat, which is fine. */
export interface AssistantChatDeleted {
  id: string;
  deleted: boolean;
}
