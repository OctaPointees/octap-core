import type { OrganizationPersona } from './system-users.js';

/**
 * Dashboard assistant token usage: what the model used to answer each turn, per organization.
 * Core records one row per assistant turn that reached the model, with the counts the provider
 * reported. `GET /v1/console/organizations/{organizationId}/assistant-usage`, Owner only.
 *
 * Covers the dashboard assistant only. An outside MCP host runs its own model, so Core never sees
 * its tokens; its calls are in the MCP tool call trail (`mcp-tool-calls`).
 */

/** The longest range one read may cover, in days. */
export const ASSISTANT_USAGE_MAX_RANGE_DAYS = 366;
/** The range a read covers when it names none, ending now. */
export const ASSISTANT_USAGE_DEFAULT_RANGE_DAYS = 30;

/** How a turn ended: a stop reason, `error`, or `aborted` (the user left before the model finished). */
export type AssistantUsageOutcome = 'complete' | 'tool_limit' | 'length' | 'refused' | 'error' | 'aborted';

/**
 * `from` and `to` are ISO 8601 date-times with an offset or Z; `to` defaults to now and `from` to
 * `ASSISTANT_USAGE_DEFAULT_RANGE_DAYS` before it. `timeZone` (IANA, default UTC) sets where each day
 * of `byDay` starts. `userId` narrows every figure to one user.
 */
export interface AssistantUsageQuery {
  from?: string;
  to?: string;
  timeZone?: string;
  userId?: string;
}

export interface AssistantUsageTotals {
  /** Assistant turns that reached the model. */
  turns: number;
  inputTokens: number;
  outputTokens: number;
  /** Input tokens the provider read from its prompt cache; part of `inputTokens`, not added to it. */
  cacheReadTokens: number;
  /** Model calls: a turn makes more than one when Core asks the model to correct its answer. */
  modelCalls: number;
  /**
   * Turns whose counts are short: a model call was cut off before the provider reported its final
   * usage, so the figures hold only what it had reported.
   */
  partialTurns: number;
}

export interface AssistantUsageDay extends AssistantUsageTotals {
  /** `YYYY-MM-DD` in the query's time zone. Days with no turns are left out. */
  date: string;
}

export interface AssistantUsageUser extends AssistantUsageTotals {
  user: {
    id: string;
    /** The user's name or email as it is now; null once the user is removed. */
    label: string | null;
  };
}

export interface AssistantUsageModel extends AssistantUsageTotals {
  /** The provider's model id, such as `gpt-5`. */
  model: string;
}

export interface AssistantUsageSummary {
  from: string;
  to: string;
  timeZone: string;
  totals: AssistantUsageTotals;
  /** Oldest first. */
  byDay: AssistantUsageDay[];
  /** Most tokens (input plus output) first. */
  byUser: AssistantUsageUser[];
  /** Most tokens (input plus output) first. */
  byModel: AssistantUsageModel[];
}

/** One turn's record, as Core writes it. Not returned by the API; the summary is. */
export interface AssistantUsageRecord {
  organizationId: string;
  userId: string;
  persona: OrganizationPersona;
  requestId: string;
  model: string;
  outcome: AssistantUsageOutcome;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  modelCalls: number;
  partial: boolean;
  toolCalls: number;
}
