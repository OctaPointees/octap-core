import type {
  OrganizationEventData,
  OrganizationEventSubject,
  OrganizationEventType,
  OrganizationStreamEvent,
} from '@octap/contracts';
import type { OrganizationEvent } from '#infra/db/repositories/events.repository.js';

type SubjectOf = { [T in OrganizationEventType]: (data: OrganizationEventData<T>) => OrganizationEventSubject };

const voucher = (data: { voucherId: string; batchId: string | null }): OrganizationEventSubject => ({
  kind: 'voucher',
  id: data.voucherId,
  batchId: data.batchId,
});

/**
 * What each event type is about. Typed over every `OrganizationEventType` (webhook and internal), so
 * a new event type does not compile until it says which subject it reports, and then reaches the
 * console stream on its own.
 */
const SUBJECT_OF: SubjectOf = {
  'credits.earned': (data) => ({
    kind: 'loyaltyTransaction',
    id: data.transactionId,
    memberId: data.organizationEndUserId,
  }),
  'credits.earn.confirmed': (data) => ({
    kind: 'loyaltyTransaction',
    id: data.transactionId,
    memberId: data.organizationEndUserId,
  }),
  'credits.earn.failed': (data) => ({
    kind: 'loyaltyTransaction',
    id: data.transactionId,
    memberId: data.organizationEndUserId,
  }),
  'credits.earn.awaiting_budget': (data) => ({
    kind: 'loyaltyTransaction',
    id: data.transactionId,
    memberId: data.organizationEndUserId,
  }),
  'credits.redemption.confirmed': (data) => ({
    kind: 'loyaltyTransaction',
    id: data.transactionId,
    memberId: data.organizationEndUserId,
  }),
  // The member's balance or vouchers changed; the activity itself has no console screen yet.
  'activity.unrecognised': (data) => ({ kind: 'member', id: data.organizationEndUserId }),
  // Role gaps: the disputes inbox is per member until it has a screen of its own per dispute.
  'member.dispute.opened': (data) => ({ kind: 'member', id: data.organizationEndUserId }),
  'member.dispute.resolved': (data) => ({ kind: 'member', id: data.organizationEndUserId }),
  'credits.reversed': (data) => ({
    kind: 'loyaltyTransaction',
    id: data.reversalTransactionId,
    memberId: data.organizationEndUserId,
  }),
  'voucher.granted': (data) => ({
    kind: 'voucherOwnership',
    id: data.voucherOwnershipId,
    voucherId: data.voucherId,
    memberId: data.organizationEndUserId,
  }),
  'voucher.redeemed': (data) => ({
    kind: 'voucherOwnership',
    id: data.voucherOwnershipId,
    voucherId: data.voucherId,
    memberId: data.organizationEndUserId,
  }),
  'voucher.created': voucher,
  'voucher.submitted': voucher,
  'voucher.returned': voucher,
  'voucher.activated': voucher,
  'voucher.publish.failed': voucher,
  'voucher.paused': voucher,
  'voucher.archived': voucher,
  'voucher.expired': voucher,
  'voucher.member_expired': (data) => ({
    kind: 'voucherOwnership',
    id: data.voucherOwnershipId,
    voucherId: data.voucherId,
    memberId: data.organizationEndUserId,
  }),
  'voucher.member_expiring': (data) => ({
    kind: 'voucherOwnership',
    id: data.voucherOwnershipId,
    voucherId: data.voucherId,
    memberId: data.organizationEndUserId,
  }),
  'credits.redemption.failed': (data) => ({
    kind: 'loyaltyTransaction',
    id: data.transactionId,
    memberId: data.organizationEndUserId,
  }),
  'membership.level.changed': (data) => ({ kind: 'member', id: data.organizationEndUserId }),
  'membership.settings.changed': () => ({ kind: 'membershipSettings' }),
  'member.created': (data) => ({ kind: 'member', id: data.organizationEndUserId }),
  'budget.low': () => ({ kind: 'issuanceBudget' }),
  'budget.issuance_unusual': () => ({ kind: 'issuanceBudget' }),
  'points.expiring': (data) => ({ kind: 'member', id: data.organizationEndUserId }),
  'license.usage_threshold': () => ({ kind: 'license' }),
  'license.expiry_notice': () => ({ kind: 'license' }),
  'budget.topped_up': () => ({ kind: 'issuanceBudget' }),
  'budget.top_up.failed': () => ({ kind: 'issuanceBudget' }),
  'program.provisioned': () => ({ kind: 'program' }),
  'program.provision.failed': () => ({ kind: 'program' }),
  'program.earn_rate.changed': () => ({ kind: 'program' }),
  'program.earn_rate.failed': () => ({ kind: 'program' }),
  'program.rules.scheduled': () => ({ kind: 'program' }),
  'program.rules.changed': () => ({ kind: 'program' }),
  'program.rules.failed': () => ({ kind: 'program' }),
  'license.activated': () => ({ kind: 'license' }),
  'license.renewed': () => ({ kind: 'license' }),
  'license.payment_needs_attention': () => ({ kind: 'license' }),
  'license.upgraded': () => ({ kind: 'license' }),
  'webhook.test': (data) => ({ kind: 'webhookEndpoint', id: data.endpointId }),
  'webhook.endpoint.auto_disabled': (data) => ({ kind: 'webhookEndpoint', id: data.endpointId }),
  'signer.refused_repeatedly': () => ({ kind: 'program' }),
  'organization.change_request.decided': (data) => ({ kind: 'changeRequest', id: data.changeRequestId }),
  'organization.suspension_scheduled': (data) => ({ kind: 'changeRequest', id: data.changeRequestId }),
  'organization.suspension_cancelled': (data) => ({ kind: 'changeRequest', id: data.changeRequestId }),
  'organization.suspended': (data) => ({ kind: 'changeRequest', id: data.changeRequestId }),
  'organization.reinstated': (data) => ({ kind: 'changeRequest', id: data.changeRequestId }),
  'organization.closure_scheduled': (data) => ({ kind: 'changeRequest', id: data.changeRequestId }),
  'organization.closure_cancelled': (data) => ({ kind: 'changeRequest', id: data.changeRequestId }),
  'organization.closed': (data) => ({ kind: 'changeRequest', id: data.changeRequestId }),
  'license.limit_refused': () => ({ kind: 'license' }),
  'platform.announcement': (data) => ({ kind: 'announcement', id: data.announcementId }),
};

/**
 * The stream's message for `event`: its ids and subject, never its payload. `null` for a type this
 * build does not know (recorded by a newer deployment during a rollout): skipped, not guessed at.
 */
export function toStreamEvent(event: OrganizationEvent): OrganizationStreamEvent | null {
  const subjectOf = SUBJECT_OF[event.type as OrganizationEventType] as
    ((data: unknown) => OrganizationEventSubject) | undefined;
  if (!subjectOf) return null;
  return {
    id: event.id,
    sequence: event.sequence,
    type: event.type as OrganizationEventType,
    subject: subjectOf(event.payload),
    occurredAt: event.createdAt.toISOString(),
  };
}
