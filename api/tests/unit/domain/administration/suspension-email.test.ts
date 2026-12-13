import { describe, expect, it } from 'vitest';
import { suspensionEmail } from '#domain/administration/suspension-email.js';

const base = {
  organizationId: 'org-1',
  organizationName: 'A Coffee',
  to: 'owner@example.com',
  effectiveAt: '2026-12-20T03:00:00.000Z',
  notice: 'Your license is unpaid. Pay it under Plan & Billing.',
  contactEmail: 'support@octap.test',
};

describe('suspensionEmail', () => {
  it('says when, the notice and whom to write, in English then Vietnamese', () => {
    const { subject, text } = suspensionEmail({ ...base, kind: 'SCHEDULED' });
    expect(subject).toBe('A Coffee will be suspended on OctaP on 20 December 2026 at 10:00 (Vietnam time)');
    expect(text).toContain('Until then everything works as usual.');
    expect(text).toContain(`OctaP's note: ${base.notice}`);
    expect(text).toContain('write to support@octap.test');
    expect(text).toContain('OctaP sẽ tạm ngưng A Coffee vào 20 December 2026 at 10:00 (Vietnam time)');
    expect(text).toContain('hãy viết cho support@octap.test');
    // D4: OctaP tells no customer; the shop does.
    expect(text).toContain("OctaP doesn't tell them anything");
  });

  it('asks for a reply when no support address is set, and leaves out a missing notice', () => {
    const { text } = suspensionEmail({ ...base, kind: 'SUSPENDED', notice: null, contactEmail: null });
    expect(text).toContain('reply to this email');
    expect(text).not.toContain("OctaP's note");
  });

  it('only tells the news when a suspension is cancelled or lifted', () => {
    for (const kind of ['CANCELLED', 'REINSTATED'] as const) {
      const { text } = suspensionEmail({ ...base, kind, effectiveAt: null });
      expect(text).not.toContain('support@octap.test');
      expect(text).not.toContain(base.notice);
    }
    expect(suspensionEmail({ ...base, kind: 'REINSTATED', effectiveAt: null }).subject).toBe(
      'A Coffee is active again on OctaP',
    );
  });
});
