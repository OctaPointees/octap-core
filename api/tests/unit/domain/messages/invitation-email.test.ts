import { describe, expect, it } from 'vitest';
import { invitationDeadline, renderInvitationEmail } from '#domain/messages/invitation-email.js';
import { LOGO_CID } from '#domain/messages/logo.js';

const LINK = `https://dash.octap.example/?invitation=${'a'.repeat(64)}`;
const invitation = (parts: Partial<Parameters<typeof renderInvitationEmail>[0]> = {}) =>
  renderInvitationEmail({
    locale: 'vi',
    organizationName: 'Tiệm Bánh Mai',
    inviterName: 'Lan',
    role: 'BUSINESS_DEVELOPER',
    recipientEmail: 'an@example.com',
    link: LINK,
    // 23:30 on the 19th in Vietnam.
    expiresAt: new Date('2026-12-19T16:30:00Z'),
    ...parts,
  });

describe('invitation email', () => {
  it('invites in Vietnamese by default: who, to what, as which role, with a button and the link', () => {
    const email = invitation();
    expect(email.subject).toBe('Lan mời bạn tham gia Tiệm Bánh Mai trên OctaP');
    expect(email.html).toContain('<html lang="vi">');
    expect(email.html).toContain('Chấp nhận lời mời');
    expect(email.html).toContain(`href="${LINK}"`);
    expect(email.html).toContain(`src="cid:${LOGO_CID}"`);
    expect(email.inlineImages.map((image) => image.cid)).toEqual([LOGO_CID]);
    expect(email.text.split('\n')[0]).toBe('Tham gia Tiệm Bánh Mai trên OctaP');
    expect(email.text).toContain('Lan mời bạn tham gia Tiệm Bánh Mai với vai trò Nhà phát triển.');
    expect(email.text).toContain(`Chấp nhận lời mời: ${LINK}`);
    expect(email.text).toContain('Đăng nhập bằng Google với an@example.com');
  });

  it('writes English, and names an Owner with "an"', () => {
    const email = invitation({ locale: 'en', role: 'OWNER' });
    expect(email.subject).toBe('Lan invited you to Tiệm Bánh Mai on OctaP');
    expect(email.html).toContain('<html lang="en">');
    expect(email.text).toContain('Lan invited you to join Tiệm Bánh Mai as an Owner.');
    expect(email.text).toContain(`Accept invitation: ${LINK}`);
    expect(email.text).toContain('Works once. The link expires on 19 Dec 2026.');
  });

  it('dates the deadline in Vietnam time', () => {
    // 18:00 UTC on the 19th is 01:00 on the 20th in Vietnam.
    expect(invitationDeadline('en', new Date('2026-12-19T18:00:00Z'))).toBe('20 Dec 2026');
  });

  it('escapes names in the HTML and keeps the subject on one header line', () => {
    const email = invitation({ organizationName: 'A&B <script>\r\nBcc: x@evil.test', inviterName: '<b>Lan</b>' });
    expect(email.html).not.toContain('<script>');
    expect(email.html).not.toContain('<b>Lan</b>');
    expect(email.html).toContain('A&amp;B &lt;script&gt;');
    expect(email.subject).not.toMatch(/[\r\n]/);
  });

  it('refuses a link that is not http(s)', () => {
    expect(() => invitation({ link: 'javascript:alert(1)' })).toThrow('An email link must be http(s)');
  });
});
