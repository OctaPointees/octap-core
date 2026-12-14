import { describe, expect, it } from 'vitest';
import { NOTIFICATION_RULES, notificationRuleOf, type OrganizationEventType } from '@octap/contracts';

const rules = Object.entries(NOTIFICATION_RULES) as [
  OrganizationEventType,
  (typeof NOTIFICATION_RULES)[OrganizationEventType],
][];
const severity = (type: OrganizationEventType, data: object, side: 'console' | 'platform' = 'console') =>
  (NOTIFICATION_RULES[type]?.[side]?.severity as ((d: object) => string | null) | undefined)?.(data);

/** OctaP suspending the organization (OCT-439): the whole team needs to know. */
const SUSPENSION_EVENTS: readonly string[] = [
  'organization.suspension_scheduled',
  'organization.suspension_cancelled',
  'organization.suspended',
  'organization.reinstated',
  // The organization closing (#19), on a date the whole team works towards.
  'organization.closure_scheduled',
  'organization.closure_cancelled',
];

/** OCT-30: who is told what, and how urgently. */
describe('notification rules', () => {
  it('tells only the Owner about billing, budget, program terms and change requests', () => {
    const ownerOnly = rules.filter(
      ([type]) => /^(license|budget|program|organization)\./.test(type) && !SUSPENSION_EVENTS.includes(type),
    );
    expect(ownerOnly.length).toBeGreaterThan(0);
    for (const [type, rule] of ownerOnly)
      if (rule?.console) expect([type, rule.console.audience]).toEqual([type, 'OWNER']);
  });

  it('tells the whole team when OctaP schedules, applies, cancels or lifts a suspension', () => {
    for (const type of SUSPENSION_EVENTS)
      expect(NOTIFICATION_RULES[type as keyof typeof NOTIFICATION_RULES]?.console?.audience).toBe('MEMBER');
    expect(severity('organization.suspension_scheduled', {})).toBe('ACTION');
    expect(severity('organization.suspended', {})).toBe('ACTION');
    expect(severity('organization.suspension_cancelled', {})).toBe('INFO');
    expect(severity('organization.reinstated', {})).toBe('INFO');
    expect(severity('organization.closure_scheduled', {})).toBe('ACTION');
    expect(severity('organization.closure_cancelled', {})).toBe('INFO');
  });

  it('never notifies routine successes', () => {
    for (const type of [
      'credits.earned',
      'credits.earn.confirmed',
      'credits.redemption.confirmed',
      'voucher.granted',
      'voucher.redeemed',
      'voucher.created',
      'webhook.test',
    ] as const)
      expect(NOTIFICATION_RULES[type]).toBeNull();
  });

  it('rates by what happened, not only by type', () => {
    expect(severity('license.expiry_notice', { stage: 'DAYS_7' })).toBe('WARNING');
    expect(severity('license.expiry_notice', { stage: 'GRACE' })).toBe('ACTION');
    expect(severity('license.expiry_notice', { stage: 'DAYS_7' }, 'platform')).toBeNull();
    expect(severity('license.expiry_notice', { stage: 'EXPIRED' }, 'platform')).toBe('WARNING');
    expect(severity('license.payment_needs_attention', { reason: 'UNDERPAID' })).toBe('ACTION');
    expect(severity('license.payment_needs_attention', { reason: 'ORDER_EXPIRED' })).toBe('WARNING');
    expect(severity('organization.change_request.decided', { outcome: 'REJECTED' })).toBe('WARNING');
    expect(severity('organization.change_request.decided', { outcome: 'APPROVED' })).toBe('INFO');
  });

  it('groups earn failures by failure code', () => {
    expect(NOTIFICATION_RULES['credits.earn.failed']?.groupBy).toBe('failureCode');
  });

  it('knows no rule for a type this build does not know', () => {
    expect(notificationRuleOf('member.invited')).toBeNull();
  });

  it('tells every member about a platform announcement, as urgent as the admin marked it (OCT-396)', () => {
    const rule = NOTIFICATION_RULES['platform.announcement'];
    expect(rule?.console?.audience).toBe('MEMBER');
    expect(rule?.platform).toBeUndefined();
    expect(rule?.groupBy).toBeUndefined();
    expect(rule?.resolves).toBeUndefined();
    expect(severity('platform.announcement', { severity: 'WARNING' })).toBe('WARNING');
    expect(severity('platform.announcement', { severity: 'INFO' })).toBe('INFO');
  });
});
