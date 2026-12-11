import type { AnnouncementSeverity } from './announcements.js';
import type { GovernanceRequestType } from './governance.js';
import type { LicenseLimitRefusedEventData } from './licensing.js';
import type { WebhookEventData, WebhookEventType } from './webhooks.js';

/**
 * Organization events that are never delivered as webhooks (OCT-30): they reach the console stream and
 * in-app notifications only. One becomes a webhook by moving it into `WebhookEventType`.
 */
export type InternalEventType =
  | 'organization.change_request.decided'
  | 'license.limit_refused'
  | 'platform.announcement'
  | 'webhook.endpoint.auto_disabled'
  | 'signer.refused_repeatedly';

/**
 * `signer.refused_repeatedly` (T-L2): one of this business's websites asked OctaP's signing frame
 * to sign something other than the transaction Core had waiting for the customer, for `customers`
 * different customers today. Sent when the fifth customer is refused, once a day per business, for
 * System Admins only; nothing was signed. A refusal counts only when it came from the business's
 * own website while Core had a transaction waiting for that customer there, and each customer
 * counts once a day however often they retry.
 */
export interface SignerRefusedRepeatedlyEventData {
  /** The day, `YYYY-MM-DD` in UTC. */
  day: string;
  /** Different customers refused that day, so far. */
  customers: number;
}

/**
 * `webhook.endpoint.auto_disabled`: OctaP turned a webhook endpoint off because its deliveries kept
 * failing for `WEBHOOK_AUTO_DISABLE_AFTER_HOURS` with no success (OCT-429). Turn it back on once the
 * receiver works; replay what failed meanwhile, and read what it missed with `GET /v1/events`.
 */
export interface WebhookEndpointAutoDisabledEventData {
  endpointId: string;
  /** The URL's origin only: a webhook path often carries a token. */
  origin: string;
  failingSince: string;
  lastError: string | null;
}

/**
 * `organization.change_request.decided`: a System Admin approved or rejected one of the organization's
 * change requests. An approved program change is still on its way: its `program.*` or `budget.*`
 * result follows. Not sent for an organization application (`CREATE_ORGANIZATION`).
 */
export interface ChangeRequestDecidedEventData {
  changeRequestId: string;
  requestType: GovernanceRequestType;
  outcome: 'APPROVED' | 'REJECTED';
  /** The System Admin's reason; always given for a rejection. */
  reason: string | null;
}

/**
 * `platform.announcement`: a System Admin posted an announcement to the organization (OCT-396), such as
 * planned maintenance or new prices. One event per organization it was sent to, with the same
 * `announcementId`. Every active member sees it.
 */
export interface PlatformAnnouncementEventData {
  announcementId: string;
  title: string;
  body: string | null;
  /** An https link for more, or `null`. */
  link: string | null;
  severity: AnnouncementSeverity;
}

interface InternalEventDataOf {
  'organization.change_request.decided': ChangeRequestDecidedEventData;
  'license.limit_refused': LicenseLimitRefusedEventData;
  'platform.announcement': PlatformAnnouncementEventData;
  'webhook.endpoint.auto_disabled': WebhookEndpointAutoDisabledEventData;
  'signer.refused_repeatedly': SignerRefusedRepeatedlyEventData;
}

/** Every type recorded in an organization's event log: webhook events and internal ones. */
export type OrganizationEventType = WebhookEventType | InternalEventType;

/** The payload of each organization event type. */
export type OrganizationEventData<T extends OrganizationEventType> = T extends WebhookEventType
  ? WebhookEventData<T>
  : T extends InternalEventType
    ? InternalEventDataOf[T]
    : never;

/**
 * What changed, so a console screen knows what to refetch. Only ids: the stream never carries the
 * data itself, which is read through the REST routes and their access checks.
 */
export type OrganizationEventSubject =
  | { kind: 'voucher'; id: string; batchId: string | null }
  | { kind: 'voucherOwnership'; id: string; voucherId: string; memberId: string }
  | { kind: 'loyaltyTransaction'; id: string; memberId: string }
  | { kind: 'member'; id: string }
  | { kind: 'membershipSettings' }
  | { kind: 'issuanceBudget' }
  | { kind: 'license' }
  | { kind: 'program' }
  | { kind: 'webhookEndpoint'; id: string }
  | { kind: 'changeRequest'; id: string }
  | { kind: 'announcement'; id: string };

/**
 * One message of the console event stream (`GET /v1/console/organizations/:id/events`, OCT-326):
 * the SSE `event` is `type`, the SSE `id` is `sequence`, and `data` is this object as JSON.
 */
export interface OrganizationStreamEvent {
  /** The event's id, the same one its webhook carries. */
  id: string;
  /** Orders the organization's events; sent as the SSE `id`, so a reconnect resumes after it. */
  sequence: number;
  /** A webhook event type, or an internal one (`InternalEventType`) that no webhook carries. */
  type: OrganizationEventType;
  subject: OrganizationEventSubject;
  occurredAt: string;
}

/**
 * Stream messages about the stream itself, sent as the SSE `event` with no `id`:
 * - `stream.reset`: events since the `Last-Event-ID` are no longer available (kept 30 days) or the
 *   id is unknown. Refetch every screen, then carry on: newer events follow on the same stream.
 * - `stream.token_expired`: the Google ID token the stream was opened with expired, and the stream
 *   closes. Reconnect with a fresh token and the last `id` seen; nothing is lost.
 * - `stream.access_revoked`: the caller is no longer an active Owner or Business Developer of an
 *   active organization, and the stream closes. Don't reconnect.
 */
export const ORGANIZATION_STREAM_CONTROL = {
  reset: 'stream.reset',
  tokenExpired: 'stream.token_expired',
  accessRevoked: 'stream.access_revoked',
} as const;

export type OrganizationStreamControl = (typeof ORGANIZATION_STREAM_CONTROL)[keyof typeof ORGANIZATION_STREAM_CONTROL];
