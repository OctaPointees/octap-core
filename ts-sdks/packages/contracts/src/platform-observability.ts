import type { ApiCredentialEnvironment } from './console.js';
import type { ApiKeyBlockReason, ReasonInput } from './reasons.js';
import type { ProgramAnalyticsQuery, ProgramAnalyticsSummary } from './analytics.js';
import type {
  RequestLogCredentialRef,
  RequestLogTailQuery,
  RequestLogDetail,
  RequestLogEntry,
  RequestLogErrorGroup,
  RequestLogFilters,
  RequestLogListQuery,
  RequestLogStats,
  RequestLogSummary,
  RequestLogTimeseriesQuery,
} from './request-logs.js';

/**
 * What a System Admin reads about the platform (OCT-352), under `/v1/platform`. Figures across
 * organizations are for the platform only: no console route ever shows one merchant another's data.
 * A System Admin's read of one organization's audit log or request log is recorded in that
 * organization's own audit log (`platform.audit_log.read`, `platform.request_log.read`).
 */

/** `GET /v1/platform/analytics/summary`: the console summary's figures, summed over every organization. */
export interface PlatformAnalyticsSummary extends ProgramAnalyticsSummary {
  /** Organizations currently ACTIVE. */
  activeOrganizations: number;
}

export type PlatformOrganizationAnalyticsSort = 'earned' | 'redeemed' | 'activeMembers' | 'enrolledMembers' | 'name';

/** `GET /v1/platform/analytics/organizations`: one row per organization, paged. */
export interface PlatformOrganizationAnalyticsQuery extends ProgramAnalyticsQuery {
  /** From 1. */
  page?: number;
  /** 1–100, default 25. */
  limit?: number;
  /** Default `earned`. Figures sort largest first, `name` A to Z. */
  sort?: PlatformOrganizationAnalyticsSort;
}

/** One organization's figures in the window. An organization with no activity shows zeros. */
export interface PlatformOrganizationAnalytics {
  organizationId: string;
  name: string;
  slug: string;
  status: string;
  /** CONFIRMED earns in the window. */
  earned: number;
  /** CONFIRMED redemptions in the window. */
  redeemed: number;
  /** Distinct members with a CONFIRMED earn or redeem in the window. */
  activeMembers: number;
  /** Everyone ever enrolled, regardless of the window. */
  enrolledMembers: number;
}

export interface PlatformOrganizationAnalyticsPage {
  from: string;
  to: string;
  items: PlatformOrganizationAnalytics[];
  page: number;
  limit: number;
  /** Organizations listed: every approved one (ACTIVE, SUSPENDED or ARCHIVED), never a pending or rejected application. */
  total: number;
}

/**
 * Request-log filters across organizations. With `organizationId`, or a `credentialId` (a key
 * belongs to one organization), the read covers that organization only and is recorded in its
 * audit log.
 */
export interface PlatformRequestLogFilters extends RequestLogFilters {
  /** @format uuid */
  organizationId?: string;
}
export interface PlatformRequestLogListQuery extends RequestLogListQuery {
  /** @format uuid */
  organizationId?: string;
}
export interface PlatformRequestLogTimeseriesQuery extends RequestLogTimeseriesQuery {
  /** @format uuid */
  organizationId?: string;
}

/** The organization a logged call belongs to. */
export interface PlatformOrganizationRef {
  organizationId: string;
  organizationName: string;
}

export type PlatformRequestLogEntry = RequestLogEntry & PlatformOrganizationRef;

export interface PlatformRequestLogPage {
  items: PlatformRequestLogEntry[];
  page: number;
  limit: number;
  total: number;
}

export type PlatformRequestLogDetail = RequestLogDetail & PlatformOrganizationRef;

/**
 * `GET /v1/platform/request-logs/tail`: the console's live tail across organizations, or one with
 * `organizationId` (or a key's). Narrowed, it is recorded in that organization's audit log once,
 * when the tail opens (the call without a cursor), not on every poll.
 */
export interface PlatformRequestLogTailQuery extends RequestLogTailQuery {
  /** @format uuid */
  organizationId?: string;
}

export interface PlatformRequestLogTail {
  items: PlatformRequestLogEntry[];
  /** Opaque. Pass it back on the next poll, with the same filters. */
  cursor: string;
}

/**
 * The console summary, plus the 20 busiest organizations (empty when narrowed to one). Each key names
 * its organization; across organizations only the 20 busiest keys are listed.
 */
export interface PlatformRequestLogSummary extends Omit<RequestLogSummary, 'byCredential'> {
  byCredential: (RequestLogStats & { credential: RequestLogCredentialRef } & PlatformOrganizationRef)[];
  byOrganization: (RequestLogStats & PlatformOrganizationRef)[];
}

/** Failed calls grouped by organization, endpoint, status and error code. */
export type PlatformRequestLogErrorGroup = RequestLogErrorGroup & PlatformOrganizationRef;

/**
 * `GET /v1/platform/organizations/{organizationId}/api-credentials`: an organization's API keys as a
 * System Admin sees them, with OctaP's block and its full reason (internal ones and the note too).
 */
export interface PlatformApiCredential {
  id: string;
  name: string;
  keyPrefix: string;
  status: string;
  environment: ApiCredentialEnvironment;
  createdAt: string;
  lastUsedAt: string | null;
  blocked: { at: string; reasonCode: ApiKeyBlockReason; note: string | null } | null;
}

/**
 * `POST …/api-credentials/{credentialId}/block`: a System Admin blocks one key, with a reason from
 * `API_KEY_BLOCK_REASONS` (`OTHER` needs a note). Every call with it is then a 403 `API_KEY_BLOCKED`.
 * The organization's Owners are emailed, and its audit log records it with the reason only when it is
 * one the organization can act on. A key already blocked is returned as it is.
 */
export type BlockApiCredentialRequest = ReasonInput<ApiKeyBlockReason>;

/** `POST …/api-credentials/{credentialId}/unblock`: the key works again; Owners are emailed. */
export interface UnblockApiCredentialRequest {
  /** Internal, up to `REASON_NOTE_MAX_LENGTH` characters. */
  note?: string;
}
