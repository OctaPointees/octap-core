import { HttpException, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OneTimeCodesService, oneTimeCodeDelivery, type CodeTarget } from '#domain/otp/one-time-codes.service.js';
import { MailError } from '#infra/clients/mail/mailer.js';
import type { OtpMessage } from '#domain/messages/otp-messages.js';

const KEY = Buffer.alloc(32, 7).toString('base64');
const EMAIL: CodeTarget = { channel: 'EMAIL', destination: 'person@example.com', purpose: 'SENSITIVE_CHANGE' };
const SMS: CodeTarget = { channel: 'SMS', destination: '+84900000000', purpose: 'SENSITIVE_CHANGE' };
const EMAIL_MESSAGE: OtpMessage = {
  template: 'otp.sensitive_change',
  locale: 'en',
  organizationName: 'Tiệm Bánh Mai',
  recipientEmail: EMAIL.destination,
};
const SMS_MESSAGE: OtpMessage = { template: 'otp.phone_verify.onboarding', locale: 'vi' };

function smtpEnv() {
  vi.stubEnv('OTP_CODE_KEY', KEY);
  vi.stubEnv('OTP_DELIVERY', 'smtp');
  for (const [name, value] of Object.entries({
    SMTP_HOST: 'smtp.example.com',
    SMTP_PORT: '587',
    SMTP_USER: 'sender',
    SMTP_PASSWORD: 'not-a-real-password',
    MAIL_FROM: 'OctaP <no-reply@example.com>',
  }))
    vi.stubEnv(name, value);
}

describe('OneTimeCodesService', () => {
  const codes = { issue: vi.fn(), discard: vi.fn(), verify: vi.fn() };
  const redis = { set: vi.fn(), pttl: vi.fn(), incr: vi.fn(), expire: vi.fn(), del: vi.fn(), decr: vi.fn() };
  const mailer = { send: vi.fn() };
  const service = () => new OneTimeCodesService(codes as never, redis as never, mailer as never);

  beforeEach(() => {
    for (const mock of [...Object.values(codes), ...Object.values(redis), mailer.send]) mock.mockReset();
    codes.issue.mockResolvedValue({ id: 'code-1', expiresAt: new Date('2026-01-01T00:05:00Z') });
    codes.discard.mockResolvedValue(undefined);
    redis.set.mockResolvedValue('OK');
    redis.incr.mockResolvedValue(1);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('is off without a code key, or with smtp but no SMTP settings', () => {
    vi.stubEnv('OTP_CODE_KEY', '');
    expect(oneTimeCodeDelivery()).toBe('off');
    vi.stubEnv('OTP_CODE_KEY', KEY);
    vi.stubEnv('OTP_DELIVERY', 'smtp');
    vi.stubEnv('SMTP_HOST', '');
    expect(oneTimeCodeDelivery()).toBe('off');
    smtpEnv();
    expect(oneTimeCodeDelivery()).toBe('smtp');
  });

  it('answers 503 to issue and verify while codes are off', async () => {
    vi.stubEnv('OTP_CODE_KEY', '');
    await expect(service().issue(EMAIL, EMAIL_MESSAGE)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(service().verify(EMAIL, '123456')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('refuses SMS codes on mainnet when codes are emailed for real', async () => {
    smtpEnv();
    vi.stubEnv('SUI_NETWORK', 'mainnet');
    await expect(service().issue(SMS, SMS_MESSAGE)).rejects.toThrow('Codes by SMS are not set up here');
    expect(codes.issue).not.toHaveBeenCalled();
  });

  it('emails the code and keeps a copy as a test message, except on mainnet', async () => {
    smtpEnv();
    mailer.send.mockResolvedValue(undefined);
    await service().issue(EMAIL, EMAIL_MESSAGE, {}, new Date('2026-01-01T00:00:00Z'));
    const copy = codes.issue.mock.calls[0]![2] as { body: string; code: string; emailed: boolean };
    expect(copy).toMatchObject({ emailed: true, code: expect.stringMatching(/^\d{6}$/) });
    const sent = mailer.send.mock.calls[0]![0] as { subject: string; html: string; inlineImages: { cid: string }[] };
    expect(sent).toMatchObject({ to: EMAIL.destination, text: copy.body });
    // The template's words: the business in the subject, the code in the HTML, the logo inside the email.
    expect(sent.subject).toMatch(/^\d{6} - OctaP verification code for Tiệm Bánh Mai$/);
    expect(sent.html).toContain(`<span>${copy.code.slice(0, 3)}</span>`);
    expect(sent.inlineImages.map((image) => image.cid)).toEqual(['octap-logo']);
    expect(copy.body.split('\n')[0]).toBe(`Your verification code: ${copy.code}`);

    vi.stubEnv('SUI_NETWORK', 'mainnet');
    await service().issue(EMAIL, EMAIL_MESSAGE, {}, new Date('2026-01-01T00:00:00Z'));
    expect(codes.issue.mock.calls[1]![2]).toBeNull();
  });

  it('drops the code and gives back only the resend wait when the email fails, even if dropping fails', async () => {
    smtpEnv();
    mailer.send.mockRejectedValue(new Error('smtp down'));
    codes.discard.mockRejectedValue(new Error('db down'));
    await expect(service().issue(EMAIL, EMAIL_MESSAGE, { ip: '203.0.113.1', id: 'user-1' })).rejects.toThrow(
      'The code could not be sent. Try again.',
    );
    expect(codes.discard).toHaveBeenCalled();
    expect(redis.del).toHaveBeenCalledWith(expect.stringContaining('otp:cooldown:EMAIL:'));
    // The hourly counts stay used, so a failing mail server can't be asked again and again.
    expect(redis.decr).not.toHaveBeenCalled();
  });

  it('keeps the code when the mail server is slow, since the email may still arrive', async () => {
    smtpEnv();
    mailer.send.mockRejectedValue(new MailError('no answer from SMTP within 10000 ms', true));
    await expect(service().issue(EMAIL, EMAIL_MESSAGE)).rejects.toThrow(
      'If it arrives within 5 minutes, use that code',
    );
    expect(codes.discard).not.toHaveBeenCalled();
    expect(redis.decr).not.toHaveBeenCalled();
  });

  it('binds a code to its scope: the same code checks out for its own scope only', async () => {
    vi.stubEnv('OTP_CODE_KEY', KEY);
    vi.stubEnv('OTP_DELIVERY', 'mock');
    const scoped = { ...EMAIL, scope: 'organization:a' };
    await service().issue(scoped, EMAIL_MESSAGE);
    const [stored, , delivery] = codes.issue.mock.calls[0] as unknown as [
      Record<string, unknown>,
      Date,
      { code: string },
    ];
    expect(stored).not.toHaveProperty('scope');
    // The repository finds the open code by destination and purpose; the hash decides.
    codes.verify.mockImplementation(
      async (_target: unknown, _now: unknown, _max: unknown, matches: (hash: string) => boolean) =>
        matches(stored.codeHash as string) ? 'USED' : 'WRONG',
    );
    await expect(service().verify({ ...EMAIL, scope: 'organization:b' }, delivery.code)).resolves.toBe(false);
    await expect(service().verify(EMAIL, delivery.code)).resolves.toBe(false);
    await expect(service().verify(scoped, delivery.code)).resolves.toBe(true);
  });

  it('still answers when giving back the limits fails', async () => {
    smtpEnv();
    mailer.send.mockRejectedValue(new Error('smtp down'));
    redis.del.mockRejectedValue(new Error('redis down'));
    await expect(service().issue(EMAIL, EMAIL_MESSAGE)).rejects.toThrow('The code could not be sent. Try again.');
  });

  it('counts per IP and per requester before the destination, and expires a new counter', async () => {
    vi.stubEnv('OTP_CODE_KEY', KEY);
    vi.stubEnv('OTP_DELIVERY', 'mock');
    await service().issue(SMS, SMS_MESSAGE, { ip: '203.0.113.1', id: 'user-1' });
    expect(redis.incr.mock.calls.map(([counter]) => counter)).toEqual([
      'otp:hour:ip:203.0.113.1',
      'otp:hour:requester:user-1',
      `otp:hour:destination:SMS:${SMS.destination}`,
    ]);
    expect(redis.expire).toHaveBeenCalledTimes(3);
  });

  it('refuses past an hourly limit, and while the resend wait runs', async () => {
    vi.stubEnv('OTP_CODE_KEY', KEY);
    vi.stubEnv('OTP_DELIVERY', 'mock');
    redis.incr.mockResolvedValue(21);
    await expect(service().issue(SMS, SMS_MESSAGE, { ip: '203.0.113.1' })).rejects.toThrow('Too many codes');
    expect(redis.expire).not.toHaveBeenCalled();

    redis.incr.mockResolvedValue(1);
    redis.set.mockResolvedValue(null);
    redis.pttl.mockResolvedValue(42_100);
    const refused = await service()
      .issue(SMS, SMS_MESSAGE)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HttpException);
    expect((refused as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect((refused as HttpException).message).toBe('Wait 43 seconds before asking for another code.');
  });

  it('sends no code when Redis cannot count', async () => {
    vi.stubEnv('OTP_CODE_KEY', KEY);
    vi.stubEnv('OTP_DELIVERY', 'mock');
    redis.set.mockRejectedValue(new Error('redis down'));
    await expect(service().issue(SMS, SMS_MESSAGE)).rejects.toThrow('Codes cannot be sent right now');
    redis.set.mockRejectedValue('not an error');
    await expect(service().issue(SMS, SMS_MESSAGE)).rejects.toThrow('Codes cannot be sent right now');
    expect(codes.issue).not.toHaveBeenCalled();
  });

  it("keeps the SMS template's text as the test message, and refuses a template for another channel first", async () => {
    vi.stubEnv('OTP_CODE_KEY', KEY);
    vi.stubEnv('OTP_DELIVERY', 'mock');
    await service().issue(SMS, SMS_MESSAGE);
    const copy = codes.issue.mock.calls[0]![2] as { body: string; code: string };
    expect(copy.body).toBe(
      `OctaP: Ma xac minh so dien thoai cho tai khoan doanh nghiep OctaP cua ban la ${copy.code}. Het han sau 5 phut. Khong chia se ma nay.`,
    );

    codes.issue.mockClear();
    redis.set.mockClear();
    await expect(service().issue(SMS, EMAIL_MESSAGE)).rejects.toThrow('otp.sensitive_change is not written for SMS');
    // Nothing spent, nothing stored.
    expect(redis.set).not.toHaveBeenCalled();
    expect(codes.issue).not.toHaveBeenCalled();
  });

  it('treats anything but six digits as wrong without spending a try', async () => {
    vi.stubEnv('OTP_CODE_KEY', KEY);
    vi.stubEnv('OTP_DELIVERY', 'mock');
    for (const code of [123456, '12345', 'abcdef', undefined]) expect(await service().verify(SMS, code)).toBe(false);
    expect(codes.verify).not.toHaveBeenCalled();
  });

  it('matches only the code issued for the same target', async () => {
    vi.stubEnv('OTP_CODE_KEY', KEY);
    vi.stubEnv('OTP_DELIVERY', 'mock');
    await service().issue(SMS, SMS_MESSAGE);
    const kept = codes.issue.mock.calls[0]![0].codeHash as string;
    const code = (codes.issue.mock.calls[0]![2] as { code: string }).code;
    const check = (compare: (stored: string) => boolean) => (compare(kept) ? 'USED' : 'WRONG');
    codes.verify.mockImplementation(async (_target, _now, _max, compare) => check(compare));
    expect(await service().verify(SMS, ` ${code} `)).toBe(true);
    expect(await service().verify(EMAIL, code)).toBe(false);
    codes.verify.mockImplementation(async (_target, _now, _max, compare) => (compare('00') ? 'USED' : 'WRONG'));
    expect(await service().verify(SMS, code)).toBe(false);
  });
});
