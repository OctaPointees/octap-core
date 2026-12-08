import type { McpConfirmation } from './mcp-auth.js';
/**
 * The dashboard assistant (OCT-308): a chat in the console backed by an OpenAI model, which
 * reads the organization through the OctaP MCP server with the signed-in user's persona.
 */

/** One earlier turn of the conversation. The browser keeps the history; Core stores none. */
export interface AssistantTurn {
  role: 'user' | 'assistant';
  /** Plain text of that turn. */
  text: string;
}

/** The console pages a question can be asked beside. */
export type AssistantPageName =
  | 'dashboard'
  | 'insights'
  | 'vouchers'
  | 'campaigns'
  | 'members'
  | 'transactions'
  | 'api-keys'
  | 'webhooks'
  | 'request-log'
  | 'team'
  | 'settings';

/** The page the user has open, for what their question leaves out, such as its period. */
export interface AssistantPage {
  name: AssistantPageName;
  /** What it shows, such as its period or filters, in one line. At most 300 characters. */
  showing?: string;
}

/** `POST /v1/console/organizations/:organizationId/assistant/messages` */
export interface AssistantMessageBody {
  /** The new question. 1–4000 characters. */
  message: string;
  /**
   * The conversation so far, oldest first, starting with a user turn. At most 40 turns and 60000
   * characters together with the new message.
   */
  history?: AssistantTurn[];
  /** The user's IANA time zone, such as `Asia/Ho_Chi_Minh`, for "today" and "last week". UTC without it. */
  timeZone?: string;
  /**
   * The browser's id for this chat (a UUID). With it, Core keeps what the tools returned for a short
   * while, so a follow-up need not read it again. It names the chat only among this user's own.
   */
  chatId?: string;
  page?: AssistantPage;
}

/**
 * One event of the answer stream (`text/event-stream`; each `data:` line is one JSON event, and the
 * SSE `event:` name equals `type`). The stream always ends with `done` or `error`.
 */
export type AssistantStreamEvent =
  /** The next piece of the answer. */
  | { type: 'text'; text: string }
  /** The assistant started reading data with this tool, e.g. `find_member`. */
  | { type: 'tool'; name: string; id?: string }
  /** That tool failed or was refused, e.g. because the user's access changed. */
  | { type: 'tool_error'; name: string; id?: string }
  /** The tool call with this id returned. */
  | { type: 'tool_done'; name: string; id: string }
  /** The model declined to answer. `category` is the provider's refusal category, when there is one. */
  | { type: 'refusal'; category: string | null }
  /** The turn ended. `reason` says why the answer may be incomplete. */
  | { type: 'done'; reason: AssistantStopReason }
  /**
   * The assistant prepared a change (OCT-422). Nothing is made until the user presses Confirm: the
   * console then sends `confirmation.method` to `confirmation.path` with `confirmation.body` and the
   * header `X-Assistant-Confirmation: <confirmationId>`, signed in as the user. It works once, before
   * `expiresAt`. Cancel is `DELETE .../assistant/confirmations/{confirmationId}`. The summary comes from
   * Core's stored change, not from the model.
   */
  | { type: 'confirmation'; confirmation: McpConfirmation }
  /** The turn failed after the stream started. The message is safe to show. */
  | { type: 'error'; message: string };

/**
 * - `complete`: the answer is finished.
 * - `tool_limit`: the assistant needed more tool calls than one turn allows; ask a narrower question.
 * - `length`: the answer hit the length limit.
 * - `refused`: see the `refusal` event.
 */
export type AssistantStopReason = 'complete' | 'tool_limit' | 'length' | 'refused';

/**
 * `DELETE /v1/console/organizations/{organizationId}/assistant/confirmations/{confirmationId}` (OCT-422):
 * the user pressed Cancel, and the change the assistant prepared can't be made any more.
 */
export interface AssistantConfirmationCancelled {
  confirmationId: string;
  cancelled: true;
}
