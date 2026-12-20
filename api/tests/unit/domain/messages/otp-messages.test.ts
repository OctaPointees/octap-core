import { describe, expect, it } from 'vitest';
import { localeFrom } from '#domain/messages/locale.js';
import { LOGO_CID } from '#domain/messages/logo.js';
import { renderOtpMessage, requestedAt, type OtpMessage } from '#domain/messages/otp-messages.js';
import { SMS_MAX, SMS_NAME_MAX, smsName } from '#domain/messages/sms-text.js';

const NOW = new Date('2026-12-20T03:04:00Z');
/** The GSM-7 basic set, less what the templates never use: one character in it costs one of the 160. */
const GSM7 = /^[A-Za-z0-9 .,'&()\-!?:/+@#%]+$/;
const LONGEST_NAME = 'Công Ty Trách Nhiệm Hữu Hạn Thương Mại Dịch Vụ Đầu Tư Phát Triển';

describe('localeFrom', () => {
  it('reads the first of vi and en by preference, else Vietnamese', () => {
    expect(localeFrom(undefined)).toBe('vi');
    expect(localeFrom('')).toBe('vi');
    expect(localeFrom('en-US,en;q=0.9')).toBe('en');
    expect(localeFrom('fr-FR, en;q=0.5, vi;q=0.8')).toBe('vi');
    expect(localeFrom('vi-VN,vi;q=0.9,en;q=0.8')).toBe('vi');
    expect(localeFrom('fr, de')).toBe('vi');
    expect(localeFrom('en;q=0, vi;q=0.1')).toBe('vi');
  });
});

describe('smsName', () => {
  it('takes the marks off, keeps GSM-7 only and cuts to 40 characters', () => {
    expect(smsName('Tiệm Bánh Đào')).toBe('Tiem Banh Dao');
    expect(smsName('  Phở  ☕ Hà Nội’s  ')).toBe("Pho Ha Noi's");
    expect(smsName('🍜')).toBe('');
    const cut = smsName(LONGEST_NAME);
    expect(cut.length).toBeLessThanOrEqual(SMS_NAME_MAX);
    expect(cut).toMatch(GSM7);
    expect(cut).not.toMatch(/\s$/);
  });
});

describe('renderOtpMessage: SMS', () => {
  const sms: OtpMessage[] = (['vi', 'en'] as const).flatMap((locale) => [
    { template: 'otp.test', locale },
    { template: 'otp.phone_verify.sign_in', locale, organizationName: LONGEST_NAME },
    { template: 'otp.phone_verify.onboarding', locale },
    { template: 'otp.phone_verify.change', locale, organizationName: LONGEST_NAME },
  ]);

  it.each(sms.map((message) => [message.template, message.locale, message] as const))(
    '%s (%s) is one GSM-7 SMS, even with the longest name, and names OctaP and the code',
    (_template, _locale, message) => {
      const { text, email } = renderOtpMessage('SMS', message, '482019', NOW);
      expect(email).toBeUndefined();
      expect(text.length).toBeLessThanOrEqual(SMS_MAX);
      expect(text).toMatch(GSM7);
      expect(text.startsWith('OctaP: ')).toBe(true);
      expect(text).toContain('482019');
    },
  );

  it('says which business, and what the code is for', () => {
    const join = renderOtpMessage(
      'SMS',
      { template: 'otp.phone_verify.sign_in', locale: 'vi', organizationName: 'Tiệm Bánh Mai' },
      '482019',
      NOW,
    );
    expect(join.text).toBe(
      'OctaP: Ma xac minh so dien thoai de tham gia Tiem Banh Mai la 482019. Het han sau 5 phut. Khong chia se ma nay voi bat ky ai.',
    );
    const change = renderOtpMessage(
      'SMS',
      { template: 'otp.phone_verify.change', locale: 'en', organizationName: '🍜' },
      '482019',
      NOW,
    );
    // A name with nothing left after cleaning reads as "the business".
    expect(change.text).toBe(
      "OctaP: Your code to change your phone number at the business is 482019. Expires in 5 minutes. Didn't ask? Ignore this.",
    );
  });

  it('refuses a template not written for the channel', () => {
    expect(() =>
      renderOtpMessage(
        'SMS',
        { template: 'otp.sensitive_change', locale: 'vi', organizationName: 'A', recipientEmail: 'a@example.com' },
        '482019',
        NOW,
      ),
    ).toThrow('otp.sensitive_change is not written for SMS');
    expect(() =>
      renderOtpMessage('EMAIL', { template: 'otp.phone_verify.onboarding', locale: 'vi' }, '1', NOW),
    ).toThrow('otp.phone_verify.onboarding is not written for EMAIL');
  });
});

describe('renderOtpMessage: email', () => {
  const sensitive = (locale: 'vi' | 'en', organizationName = 'Tiệm Bánh Mai'): OtpMessage => ({
    template: 'otp.sensitive_change',
    locale,
    organizationName,
    recipientEmail: 'minh@example.com',
  });

  it('starts the subject with the code, names the business, and carries HTML, text and the logo', () => {
    const { text, email } = renderOtpMessage('EMAIL', sensitive('vi'), '482019', NOW);
    // The code first, so Gmail and Apple Mail can offer it ("Copy code").
    expect(email!.subject).toBe('482019 - Mã xác minh OctaP cho Tiệm Bánh Mai');
    expect(email!.inlineImages.map((image) => image.cid)).toEqual([LOGO_CID]);
    expect(email!.inlineImages[0]!.content.subarray(1, 4).toString()).toBe('PNG');
    expect(email!.html).toContain(`src="cid:${LOGO_CID}"`);
    expect(email!.html).toContain('<html lang="vi">');
    // Manrope where web fonts load; Outlook on Windows ignores them, so it gets system fonts, not Times.
    expect(email!.html).toContain("font:400 15px/1.65 'Manrope', Helvetica, Arial,");
    expect(email!.html).toMatch(
      /<!--\[if mso\]><style>[^<]*font-family:Helvetica,Arial,sans-serif!important[^<]*<\/style><!\[endif\]-->/,
    );
    // Split 3 + 3 to read, copied as six digits.
    expect(email!.html).toContain('<span>482</span><span style="padding-left:16px">019</span>');
    expect(email!.html).not.toMatch(/<script|<svg/i);
    expect(text.split('\n')[0]).toBe('Mã xác minh của bạn: 482019');
    expect(text).toContain('Tiệm Bánh Mai');
    expect(text).toContain('minh@example.com');
    expect(text).toContain(requestedAt('vi', NOW));
  });

  it('writes English for an English reader, in Vietnam time', () => {
    const { text, email } = renderOtpMessage('EMAIL', sensitive('en'), '482019', NOW);
    expect(email!.subject).toBe('482019 - OctaP verification code for Tiệm Bánh Mai');
    expect(email!.html).toContain('<html lang="en">');
    expect(text.split('\n')[0]).toBe('Your verification code: 482019');
    expect(requestedAt('en', NOW)).toBe('20 Dec 2026, 10:04 (GMT+7)');
  });

  it("escapes a business's name in the HTML, and keeps it on one header line", () => {
    const { email } = renderOtpMessage('EMAIL', sensitive('en', 'A&B <script>\r\nBcc: x@evil.test'), '482019', NOW);
    expect(email!.html).toContain('A&amp;B &lt;script&gt;');
    expect(email!.html).not.toContain('<script>');
    expect(email!.subject).toBe('482019 - OctaP verification code for A&B <script> Bcc: x@evil.test');
    expect(email!.subject).not.toMatch(/[\r\n]/);
  });

  it('has a test template for both channels', () => {
    expect(renderOtpMessage('EMAIL', { template: 'otp.test', locale: 'en' }, '482019', NOW).email!.subject).toBe(
      '482019 - OctaP test verification code',
    );
    expect(renderOtpMessage('SMS', { template: 'otp.test', locale: 'vi' }, '482019', NOW).text).toBe(
      'OctaP: 482019 la ma xac minh thu nghiem. Het han sau 5 phut. Khong chia se ma nay.',
    );
  });
});
