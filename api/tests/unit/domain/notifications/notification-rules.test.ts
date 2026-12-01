import { describe, expect, it } from 'vitest';
import { NOTIFICATION_RULES, notificationRuleOf, type OrganizationEventType } from '@octap/contracts';

const rules = Object.entries(NOTIFICATION_RULES) as [
  OrganizationEventType,
  (typeof NOTIFICATION_RULES)[OrganizationEventType],
][];
const severity = (type: OrganizationEventType, data: object, side: 'console' | 'platform' = 'console') =>
  (NOTIFICATION_RULES[type]?.[side]?.severity as ((d: object) => string | null) | undefined)?.(data);

/** OCT-30: who is told what, and how urgently. */
describe('notification rules', () => {
  it('tells only the Owner about billing, budget, program terms and change requests', () => {
    const ownerOnly = rules.filter(([type]) => /^(license|budget|program|organization)\./.test(type));
    expect(ownerOnly.length).toBeGreaterThan(0);
    for (const [type, rule] of ownerOnly)
      if (rule?.console) expect([type, rule.console.audience]).toEqual([type, 'OWNER']);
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
});
