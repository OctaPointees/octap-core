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
  it('says when, what members get back and lose, and what stays readable, one fact a line, in both languages', () => {
    const { subject, text } = closureEmail({ ...base, kind: 'SCHEDULED' });
    expect(subject).toBe('A Coffee closes on OctaP on 13 January 2027 at 10:00 (Vietnam time)');
    expect(text).toContain('refunded as points, whatever their refund policy');
    expect(text).toContain('usable until the closing date at the latest');
    expect(text).toContain('Points and vouchers still unused on the closing date are lost.');
    expect(text).toContain('No license renewal or charge falls after the closing date');
    expect(text).toContain('Vouchers ended today stay ended');
    expect(text).toContain('Owners can still read, check and export the sealed records in Audit');
    expect(text).toContain('OctaP does not write to them');
    expect(text).toContain('Write to support@octap.test');
    expect(text).toContain('Tổ chức sẽ đóng vào 13 January 2027 at 10:00 (Vietnam time)');
    expect(text).toContain('dù chính sách hoàn của voucher là gì');
    expect(text).not.toContain('founder');
  });

  it('says how many copies are not refunded yet, and that OctaP keeps trying', () => {
    const { subject, text } = closureEmail({ ...base, kind: 'REFUNDS_INCOMPLETE', unrefunded: 2 });
    expect(subject).toBe('A Coffee: 2 vouchers bought with points are not refunded yet');
    expect(text).toContain('OctaP tries again every minute until the closing date');
    expect(text).toContain('2 voucher chưa dùng');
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
    expect(cancelled.text).toContain('stay ended');
    const closed = closureEmail({ ...base, kind: 'CLOSED' });
    expect(closed.subject).toBe('A Coffee is closed on OctaP');
    expect(closed.text).toContain('Its API keys are revoked');
    expect(closed.text).not.toContain('could not be refunded');
  });

  it('says how many copies were left unrefunded at the close, without promising another try', () => {
    const { text } = closureEmail({ ...base, kind: 'CLOSED', unrefunded: 3 });
    expect(text).toContain('3 unused vouchers customers bought with points could not be refunded before it closed');
    expect(text).toContain('3 voucher chưa dùng mà khách đã mua bằng điểm không hoàn được trước khi đóng');
    expect(text).not.toContain('tries again');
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
