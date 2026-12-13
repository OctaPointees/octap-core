import type { OrganizationPersona } from './system-users.js';

/**
 * MCP tool calls (OCT-296): who used which MCP tool, for which organization, and with what result.
 * Core writes one record per tool call from the requests the MCP server makes with the user's MCP
 * access token, so the MCP process cannot leave a call out.
 * `GET /v1/console/organizations/{organizationId}/mcp-tool-calls`, Owner only.
 */

/**
 * Every Core request made with an MCP access token names the tool call it serves: the tool, and an
 * id the MCP server draws once per call. A tool that makes several requests (`get_member`) sends the
 * same id on each, so the call is one record. Core refuses an MCP request without them.
 */
export const MCP_TOOL_HEADER = 'x-octap-mcp-tool';
export const MCP_CALL_HEADER = 'x-octap-mcp-call';

/** Kept for a year, then deleted by the worker. */
export const MCP_TOOL_CALL_RETENTION_DAYS = 365;

/**
 * `DENIED`: Core refused the caller (401 or 403). `ERROR`: any other failure, including a 404.
 * When a call's requests end differently, the record keeps the first failure.
 */
export type McpToolCallOutcome = 'SUCCESS' | 'DENIED' | 'ERROR';

export interface McpToolCallEntry {
  /** The id the MCP server gave the call. */
  callId: string;
  /** When the call's first request reached Core. */
  occurredAt: string;
  user: {
    id: string;
    /** The user's name or email as it is now; null once the user is removed. */
    label: string | null;
  };
  /** The MCP host's OAuth client id, or `octap-dashboard-assistant` for the dashboard assistant. */
  clientId: string;
  /**
   * The name the host registered with, e.g. "Claude Code" (OCT-437); "Dashboard assistant" for the
   * assistant, "MCP client" when the client id no longer verifies. Chosen by the host: show as text.
   */
  clientName: string;
  /** The persona the token was issued for. */
  persona: OrganizationPersona;
  tool: string;
  outcome: McpToolCallOutcome;
  /** Core's HTTP status for the request the outcome comes from. */
  httpStatus: number;
  /** That request's `X-Request-Id`, to match OctaP's own logs. */
  requestId: string | null;
  /**
   * Core's own time on the call, summed over its requests, in ms. A slow conversation with small
   * values here is the host and the model, not Core.
   */
  durationMs: number;
  /**
   * Set by write tools only: what the call changed and how it was confirmed. Null on reads. The
   * change itself is in the audit log, under the same request id.
   */
  write: {
    targetType: string | null;
    targetId: string | null;
    confirmationId: string | null;
    idempotencyKey: string | null;
  } | null;
}

/** Newest first. `limit` 1–100 (default 50), `cursor` from the last page's `nextCursor`. Times are ISO 8601. */
export interface McpToolCallQuery {
  limit?: number;
  cursor?: string;
  from?: string;
  to?: string;
  userId?: string;
  tool?: string;
  outcome?: McpToolCallOutcome;
}

export interface McpToolCallPage {
  items: McpToolCallEntry[];
  nextCursor: string | null;
}

/**
 * `GET /v1/console/organizations/{organizationId}/mcp-tool-calls/summary` (OCT-437), Owner only: how
 * much MCP is used and how often it fails, over `from`–`to` (default: the last 30 days, at most 92).
 */
export interface McpToolCallSummaryQuery {
  from?: string;
  to?: string;
}

export interface McpToolCallCounts {
  total: number;
  success: number;
  denied: number;
  error: number;
}

export interface McpToolCallSummary {
  /** ISO 8601, as used. */
  from: string;
  to: string;
  totals: McpToolCallCounts;
  /** One entry per UTC day with calls, oldest first. `day` is `YYYY-MM-DD`. */
  days: Array<McpToolCallCounts & { day: string }>;
  /** The 10 most used tools, most used first. */
  tools: Array<McpToolCallCounts & { tool: string }>;
  /** Everyone who made a call, most calls first. `label` as in `McpToolCallEntry.user`. */
  users: Array<McpToolCallCounts & { id: string; label: string | null }>;
}
