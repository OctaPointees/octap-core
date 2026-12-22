import type { DisputeKind } from './disputes.js';
import type { GovernanceRequestType } from './governance.js';
import type { LicenseState, LicenseTier, PaymentTransferStatus } from './licensing.js';
import type { OrganizationEventData, OrganizationEventType } from './organization-events.js';

/**
 * In-app notifications (OCT-30), for the business console and the platform portal. Two layers that
 * never mix:
 *
 * - **Feed**: organization events (the outbox) that need a person, newest first, with an unread count
 *   kept by a per-user read mark. Reading clears the count and nothing else.
 * - **Open items**: things still waiting for someone (a voucher to approve, a license to renew, a
 *   transfer to settle), read live from their own records. One leaves the list only when it is
 *   resolved, never because it was read.
 */

/** How urgent a notification is, most urgent first. */
export type NotificationSeverity = 'ACTION' | 'WARNING' | 'INFO';
export const NOTIFICATION_SEVERITIES: readonly NotificationSeverity[] = ['ACTION', 'WARNING', 'INFO'];

/**
 * Who in the organization a console notification is for. `OWNER`: the Owner only, for what only an
 * Owner can resolve (billing, budget, program terms). `MEMBER`: the Owner and Business Developers.
 */
export type NotificationAudience = 'OWNER' | 'MEMBER';

/** What an open item is waiting for. Add a kind to `OpenItemCountsByKind` too. */
export type OpenItemKind =
  // Console
  | 'voucherApproval'
  | 'campaignApproval'
  | 'voucherPublishFailed'
  | 'licenseRenewal'
  | 'paymentUnderpaid'
  | 'memberDispute'
  // Platform
  | 'organizationApplication'
  | 'changeRequest'
  | 'paymentTransfer'
  | 'identityDataAlert'
  | 'identityRetentionOverdue';

/** How long a grouped notification's bucket lasts, aligned to the clock (14:00, 14:15, …). */
export const NOTIFICATION_GROUP_WINDOW_MINUTES = 15;

/** Whether and how an event type notifies. */
export interface NotificationRule<T extends OrganizationEventType> {
  /** In the organization's console. */
  console?: { audience: NotificationAudience; severity: (data: OrganizationEventData<T>) => NotificationSeverity };
  /** In the platform portal. `null` from `severity`: this one does not notify the platform. */
  platform?: { severity: (data: OrganizationEventData<T>) => NotificationSeverity | null };
  /**
   * Events of this type with the same value of this payload field, in the same
   * `NOTIFICATION_GROUP_WINDOW_MINUTES` bucket, show as one notification with a count. Each event is
   * still recorded on its own; grouping happens only when the feed is read.
   */
  groupBy?: string;
  /** Open items this event may have changed: a client refetches them when it arrives. */
  resolves?: readonly OpenItemKind[];
}

const always = (severity: NotificationSeverity) => (): NotificationSeverity => severity;

/**
 * Every organization event type's rule, or `null` when it never notifies: a routine success the
 * person who caused it already knows about. Typed over every `OrganizationEventType`, so a new event
 * type does not compile until it says whether it notifies.
 */
export const NOTIFICATION_RULES: { [T in OrganizationEventType]: NotificationRule<T> | null } = {
  'credits.earned': null,
  'credits.earn.confirmed': null,
  // Customers wait for points until the Owner tops up: the Owner must act.
  'credits.earn.awaiting_budget': {
    console: { audience: 'OWNER', severity: always('WARNING') },
    groupBy: 'organizationEndUserId',
  },
  'credits.earn.failed': {
    console: { audience: 'MEMBER', severity: always('WARNING') },
    groupBy: 'failureCode',
  },
  'credits.redemption.confirmed': null,
  'credits.reversed': null,
  // OctaP gives it back on its own; the Owner and System Admins should know it happened.
  'activity.unrecognised': {
    console: { audience: 'OWNER', severity: always('WARNING') },
    platform: { severity: always('WARNING') },
  },
  'voucher.granted': null,
  'voucher.redeemed': null,
  'voucher.created': null,
  'voucher.submitted': {
    console: { audience: 'OWNER', severity: always('ACTION') },
    resolves: ['voucherApproval'],
  },
  'voucher.returned': {
    console: { audience: 'MEMBER', severity: always('ACTION') },
    resolves: ['voucherApproval'],
  },
  'voucher.activated': {
    console: { audience: 'MEMBER', severity: always('INFO') },
    resolves: ['voucherApproval', 'voucherPublishFailed'],
  },
  'voucher.publish.failed': {
    console: { audience: 'MEMBER', severity: always('ACTION') },
    platform: { severity: always('WARNING') },
    resolves: ['voucherPublishFailed'],
  },
  'voucher.paused': null,
  'voucher.archived': { resolves: ['voucherPublishFailed'] },
  'voucher.expired': { console: { audience: 'MEMBER', severity: always('INFO') } },
  'voucher.member_expired': null,
  'voucher.member_expiring': null,
  // A customer's own changes: the business's systems act on them, not a person in the console.
  'membership.level.changed': null,
  'membership.settings.changed': null,
  'member.created': null,
  // The Owner or a Business Developer answers it in the console's disputes inbox.
  'member.dispute.opened': {
    console: { audience: 'MEMBER', severity: always('ACTION') },
    resolves: ['memberDispute'],
  },
  'member.dispute.resolved': { resolves: ['memberDispute'] },
  // The customer sees it at the till or in the claim; a hold that ran out is routine.
  'credits.redemption.failed': null,
  'budget.low': { console: { audience: 'OWNER', severity: always('WARNING') } },
  'budget.issuance_unusual': { console: { audience: 'OWNER', severity: always('WARNING') } },
  // A reminder to the customer, sent by the business's own systems.
  'points.expiring': null,
  'license.usage_threshold': {
    console: { audience: 'OWNER', severity: always('WARNING') },
    // The System Admin hears of 100% only: 80% is the Owner's early warning.
    platform: { severity: (data) => (data.threshold === 100 ? 'WARNING' : null) },
  },
  'license.expiry_notice': {
    console: {
      audience: 'OWNER',
      severity: (data) => (data.stage === 'GRACE' || data.stage === 'EXPIRED' ? 'ACTION' : 'WARNING'),
    },
    platform: { severity: (data) => (data.stage === 'GRACE' || data.stage === 'EXPIRED' ? 'WARNING' : null) },
    resolves: ['licenseRenewal'],
  },
  'budget.topped_up': { console: { audience: 'OWNER', severity: always('INFO') } },
  'budget.top_up.failed': {
    console: { audience: 'OWNER', severity: always('WARNING') },
    platform: { severity: always('WARNING') },
  },
  'program.provisioned': {
    console: { audience: 'OWNER', severity: always('INFO') },
    platform: { severity: always('INFO') },
  },
  'program.provision.failed': {
    console: { audience: 'OWNER', severity: always('WARNING') },
    platform: { severity: always('WARNING') },
  },
  'program.earn_rate.changed': { console: { audience: 'OWNER', severity: always('INFO') } },
  'program.earn_rate.failed': {
    console: { audience: 'OWNER', severity: always('WARNING') },
    platform: { severity: always('WARNING') },
  },
  'program.rules.scheduled': { console: { audience: 'OWNER', severity: always('INFO') } },
  'program.rules.changed': { console: { audience: 'OWNER', severity: always('INFO') } },
  'program.rules.failed': {
    console: { audience: 'OWNER', severity: always('WARNING') },
    platform: { severity: always('WARNING') },
  },
  'license.activated': {
    console: { audience: 'OWNER', severity: always('INFO') },
    platform: { severity: always('INFO') },
    resolves: ['licenseRenewal', 'paymentUnderpaid'],
  },
  'license.renewed': {
    console: { audience: 'OWNER', severity: always('INFO') },
    platform: { severity: always('INFO') },
    resolves: ['licenseRenewal', 'paymentUnderpaid'],
  },
  'license.upgraded': {
    console: { audience: 'OWNER', severity: always('INFO') },
    platform: { severity: always('INFO') },
    resolves: ['licenseRenewal', 'paymentUnderpaid'],
  },
  'license.payment_needs_attention': {
    // Short: the Owner can send the rest. Otherwise OctaP settles it (refund), so it is for information.
    console: { audience: 'OWNER', severity: (data) => (data.reason === 'UNDERPAID' ? 'ACTION' : 'WARNING') },
    platform: { severity: always('WARNING') },
    resolves: ['paymentUnderpaid'],
  },
  'webhook.test': null,
  // OctaP suspends the organization (OCT-439): every member of its team is told, before and when.
  'organization.suspension_scheduled': { console: { audience: 'MEMBER', severity: always('ACTION') } },
  'organization.suspension_cancelled': { console: { audience: 'MEMBER', severity: always('INFO') } },
  'organization.suspended': { console: { audience: 'MEMBER', severity: always('ACTION') } },
  'organization.reinstated': { console: { audience: 'MEMBER', severity: always('INFO') } },
  // The business closes itself (#19): the whole team is told when it's scheduled and if it's cancelled.
  'organization.closure_scheduled': { console: { audience: 'MEMBER', severity: always('ACTION') } },
  'organization.closure_cancelled': { console: { audience: 'MEMBER', severity: always('INFO') } },
  'organization.closed': null,
  // Events stop reaching the business's systems until someone turns the endpoint back on (OCT-429).
  'webhook.endpoint.auto_disabled': { console: { audience: 'MEMBER', severity: always('ACTION') } },
  'organization.change_request.decided': {
    console: { audience: 'OWNER', severity: (data) => (data.outcome === 'REJECTED' ? 'WARNING' : 'INFO') },
  },
  // A System Admin's announcement (OCT-396): for every member, as urgent as the admin marked it.
  'platform.announcement': { console: { audience: 'MEMBER', severity: (data) => data.severity } },
  // A business's website keeps asking OctaP's signing frame for something OctaP didn't prepare (T-L2).
  'signer.refused_repeatedly': { platform: { severity: always('WARNING') } },
  // The first transaction of a license month refused (OCT-346): the business is turning customers away.
  'license.limit_refused': {
    console: { audience: 'OWNER', severity: always('ACTION') },
    platform: { severity: always('WARNING') },
    resolves: ['licenseRenewal'],
  },
};

/** The rule for `type`, or `null` for a type this build does not know or that never notifies. */
export function notificationRuleOf(type: string): NotificationRule<OrganizationEventType> | null {
  const rule = (NOTIFICATION_RULES as Record<string, NotificationRule<OrganizationEventType> | null | undefined>)[type];
  return rule ?? null;
}

/**
 * One notification in a feed: one event, or a group of events of the same kind in one bucket (see
 * `NotificationRule.groupBy`). `id` and `data` are the latest event's; `sequence` is its sequence and
 * the feed's cursor. A group whose newest event is past the read mark is unread again.
 */
export interface Notification {
  id: string;
  sequence: number;
  type: OrganizationEventType;
  severity: NotificationSeverity;
  organizationId: string;
  /** How many events it stands for: 1, or more for a group. */
  count: number;
  /** When its first and latest events happened. */
  firstAt: string;
  lastAt: string;
  /** The latest event's payload, as its webhook carries it (`OrganizationEventData`). */
  data: Record<string, unknown>;
  unread: boolean;
}

export interface NotificationPage {
  items: Notification[];
  /**
   * Pass as `beforeSequence` for the next, older page; `null` once there is no more. A page can
   * hold fewer than `limit` items and still have a next one.
   */
  nextBeforeSequence: number | null;
  /**
   * In the main view: whether there are notifications from before the user's first look at this
   * feed, shown only when asked for with `earlier` (a "show earlier" control). Always `false` in
   * the `earlier` view.
   */
  hasEarlier: boolean;
}

/**
 * `GET …/notifications`. `limit` 1–100, default 30. The main view starts at the user's first look at
 * the feed: a newcomer does not see what happened before they arrived. `earlier: true` reads those
 * older notifications instead, newest first, with the same paging.
 */
export interface NotificationListQuery {
  beforeSequence?: number;
  limit?: number;
  earlier?: boolean;
}

/** `GET /v1/platform/notifications`: also narrowed to one organization, or to one severity. */
export interface PlatformNotificationListQuery extends NotificationListQuery {
  organizationId?: string;
  severity?: NotificationSeverity;
}

/**
 * `POST …/notifications/read`: marks everything up to `upToSequence` (the newest `sequence` the
 * client has shown) read. The mark only moves forward.
 */
export interface MarkNotificationsReadInput {
  upToSequence: number;
}

export interface NotificationReadMark {
  lastReadSequence: number;
}

/** An open item, by what it is waiting for. Every one is waiting for an action, so it has no severity. */
export type OpenItem =
  | {
      kind: 'voucherApproval';
      /** The approval request. */
      id: string;
      organizationId: string;
      createdAt: string;
      voucherId: string;
      voucherCode: string;
      voucherTitle: string;
    }
  | {
      /**
       * A campaign a Business Developer drafted, which only the Owner can activate: activating it is
       * its approval. It waits while it is a DRAFT whose window has not passed.
       */
      kind: 'campaignApproval';
      /** The campaign. */
      id: string;
      organizationId: string;
      createdAt: string;
      campaignName: string;
      startsAt: string;
      endsAt: string;
    }
  | {
      kind: 'voucherPublishFailed';
      /** The voucher. */
      id: string;
      organizationId: string;
      createdAt: string;
      voucherCode: string;
      voucherTitle: string;
    }
  | {
      kind: 'licenseRenewal';
      /** The license. */
      id: string;
      organizationId: string;
      createdAt: string;
      state: Exclude<LicenseState, 'ACTIVE'>;
      tier: LicenseTier;
      planName: string;
      endsAt: string;
      graceEndsAt: string;
    }
  | {
      kind: 'paymentUnderpaid';
      /** The order. */
      id: string;
      organizationId: string;
      createdAt: string;
      paymentCode: string;
      expectedVnd: number;
      /** What the short transfers for it added up to so far. */
      receivedVnd: number;
      orderExpiresAt: string;
    }
  | {
      /**
       * A member's dispute nobody answered yet: it stays until it is rejected, marked handled or
       * fixed, so it can't be ignored by reading the bell. `createdAt` is when it was filed.
       */
      kind: 'memberDispute';
      /** The dispute. */
      id: string;
      organizationId: string;
      createdAt: string;
      disputeKind: DisputeKind;
      memberName: string | null;
    }
  | {
      kind: 'organizationApplication';
      /** The change request. */
      id: string;
      organizationId: string;
      createdAt: string;
      organizationName: string;
    }
  | {
      kind: 'changeRequest';
      /** The change request. */
      id: string;
      organizationId: string;
      createdAt: string;
      requestType: GovernanceRequestType;
    }
  | {
      kind: 'paymentTransfer';
      /** The transfer. */
      id: string;
      /** `null`: the transfer named no organization (no code, or an unknown one). */
      organizationId: string | null;
      createdAt: string;
      status: Extract<PaymentTransferStatus, 'UNMATCHED' | 'MATCHED'>;
      reason: string | null;
      amountVnd: number;
      /** For a MATCHED transfer: what was paid above the order and not yet sent back. */
      owedRefundVnd: number;
    }
  | {
      /** A System Admin's looks at identity files that need another System Admin's eye. */
      kind: 'identityDataAlert';
      /** The alert. */
      id: string;
      organizationId: string | null;
      createdAt: string;
      alertKind: 'MANY_READS' | 'READ_OUTSIDE_REVIEW';
      /** The System Admin whose reads raised it. */
      actorEmail: string | null;
    }
  | {
      /**
       * Identity files past their retention still stored: the sweep that deletes them has stopped or
       * fails. Gone once they are deleted.
       */
      kind: 'identityRetentionOverdue';
      /** Always `identity-retention`: there is one. */
      id: string;
      organizationId: null;
      /** When the oldest overdue file should have gone. */
      createdAt: string;
      photos: number;
      certificates: number;
    };

/**
 * How many open items of each kind; a kind with none is left out. Spelled out rather than
 * `Partial<Record<OpenItemKind, number>>`, whose generated schema name would carry a file path.
 */
export interface OpenItemCountsByKind {
  voucherApproval?: number;
  campaignApproval?: number;
  voucherPublishFailed?: number;
  licenseRenewal?: number;
  paymentUnderpaid?: number;
  memberDispute?: number;
  organizationApplication?: number;
  changeRequest?: number;
  paymentTransfer?: number;
  identityDataAlert?: number;
  identityRetentionOverdue?: number;
}

export interface OpenItemCounts {
  total: number;
  byKind: OpenItemCountsByKind;
}

/** `GET /v1/console/organizations/:id/notifications/summary`. */
export interface NotificationSummary {
  /** Unread notifications, counted up to `NOTIFICATION_UNREAD_CAP` (show "99+" past it). */
  unread: number;
  openItems: OpenItemCounts;
  lastReadSequence: number;
}

/** The unread count stops counting here. */
export const NOTIFICATION_UNREAD_CAP = 100;

/** `GET …/notifications/open-items` in the console: oldest first. */
export interface OpenItemList {
  items: OpenItem[];
}

/** One organization's share of the platform's open items. `organizationId` null: no organization. */
export interface PlatformOpenItemGroup {
  organizationId: string | null;
  organizationName: string | null;
  items: OpenItem[];
}

/** `GET /v1/platform/notifications/open-items`: grouped by organization, the busiest first. */
export interface PlatformOpenItemList {
  groups: PlatformOpenItemGroup[];
}

/** `GET /v1/platform/notifications/open-items`: `organizationId` narrows it to one organization. */
export interface PlatformOpenItemQuery {
  organizationId?: string;
}

/** `GET /v1/platform/notifications/summary`, polled by the portal. */
export interface PlatformNotificationSummary extends NotificationSummary {
  /** Organizations with open items, the busiest first (at most 20). */
  organizations: { organizationId: string | null; organizationName: string | null; openItems: number }[];
}
