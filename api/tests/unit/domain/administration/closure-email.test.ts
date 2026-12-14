import { describe, expect, it, vi } from 'vitest';
import { closureEmail, closureEmailComposer } from '#domain/administration/closure-email.js';
import type { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';

const queue = vi.hoisted(() => ({ configured: false }));
vi.mock('#domain/mail/outbound-emails.service.js', () => ({
  emailQueueConfigured: () => queue.configured,
}));

const base = {
  organizationId: 'org-1',
  organizationName: 'A Coffee',
  to: 'owner@example.com',
  closesAt: '2027-01-13T03:00:00.000Z',
  contactEmail: 'support@octap.test',
};

/** #19: what each Owner reads when their organization's closing is scheduled, cancelled or done. */
describe('closureEmail', () => {
  it('says when, what members get back, what is lost and to keep the sealed records, in both languages', () => {
    const { subject, text } = closureEmail({ ...base, kind: 'SCHEDULED' });
    expect(subject).toBe('A Coffee closes on OctaP on 13 January 2027 at 10:00 (Vietnam time)');
    expect(text).toContain('refunded as points');
    expect(text).toContain('Points left on that date are lost.');
    expect(text).toContain('connect the Google Drive copy in Audit › Sealed records');
    expect(text).toContain('OctaP does not write to them');
    expect(text).toContain('Write to support@octap.test');
    expect(text).toContain('Tổ chức sẽ đóng vào 13 January 2027 at 10:00 (Vietnam time)');
    expect(text).toContain('bản sao Google Drive');
  });

  it('asks for a reply when no support address is set', () => {
    const { text } = closureEmail({ ...base, kind: 'SCHEDULED', contactEmail: null });
    expect(text).toContain('Reply to this email');
    expect(text).toContain('Hãy trả lời email này');
  });

  it('only tells the news when it is cancelled, and when it is done', () => {
    const cancelled = closureEmail({ ...base, kind: 'CANCELLED', closesAt: null });
    expect(cancelled.subject).toBe('A Coffee will not close');
    expect(cancelled.text).toContain('Everything works as before.');
    const closed = closureEmail({ ...base, kind: 'CLOSED' });
    expect(closed.subject).toBe('A Coffee is closed on OctaP');
    expect(closed.text).toContain('Its API keys are revoked');
  });

  it('queues through the outbound email service only when email is set up', () => {
    const compose = vi.fn(() => ({ id: 'mail-1' }));
    const outbound = { compose } as unknown as OutboundEmailsService;
    queue.configured = false;
    expect(closureEmailComposer(outbound)).toBeNull();
    queue.configured = true;
    const composer = closureEmailComposer(outbound)!;
    composer({ ...base, kind: 'CANCELLED', closesAt: null });
    expect(compose).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'owner@example.com', subject: 'A Coffee will not close' }),
      { organizationId: 'org-1', invitationId: null },
    );
  });
});
