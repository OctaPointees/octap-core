import { HttpException, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OneTimeCodesService, oneTimeCodeDelivery, type CodeTarget } from '#domain/otp/one-time-codes.service.js';

const KEY = Buffer.alloc(32, 7).toString('base64');
const EMAIL: CodeTarget = { channel: 'EMAIL', destination: 'person@example.com', purpose: 'SENSITIVE_CHANGE' };
const SMS: CodeTarget = { channel: 'SMS', destination: '+84900000000', purpose: 'SENSITIVE_CHANGE' };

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
    await expect(service().issue(EMAIL)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(service().verify(EMAIL, '123456')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('refuses SMS codes on mainnet when codes are emailed for real', async () => {
    smtpEnv();
    vi.stubEnv('SUI_NETWORK', 'mainnet');
    await expect(service().issue(SMS)).rejects.toThrow('Codes by SMS are not set up here');
    expect(codes.issue).not.toHaveBeenCalled();
  });

  it('emails the code without keeping it as a test message', async () => {
    smtpEnv();
    mailer.send.mockResolvedValue(undefined);
    await service().issue(EMAIL, {}, new Date('2026-01-01T00:00:00Z'));
    expect(codes.issue.mock.calls[0]![2]).toBeNull();
    expect(mailer.send.mock.calls[0]![0]).toMatchObject({ to: EMAIL.destination });
  });

  it('drops the code and gives back its limits when the email fails, even if dropping fails', async () => {
    smtpEnv();
    mailer.send.mockRejectedValue(new Error('smtp down'));
    codes.discard.mockRejectedValue(new Error('db down'));
    await expect(service().issue(EMAIL, { ip: '203.0.113.1', id: 'user-1' })).rejects.toThrow(
      'The code could not be sent. Try again.',
    );
    expect(redis.del).toHaveBeenCalledWith(expect.stringContaining('otp:cooldown:EMAIL:'));
    expect(redis.decr).toHaveBeenCalledTimes(3);
  });

  it('still answers when giving back the limits fails', async () => {
    smtpEnv();
    mailer.send.mockRejectedValue(new Error('smtp down'));
    redis.del.mockRejectedValue(new Error('redis down'));
    await expect(service().issue(EMAIL)).rejects.toThrow('The code could not be sent. Try again.');
  });

  it('counts per IP and per requester before the destination, and expires a new counter', async () => {
    vi.stubEnv('OTP_CODE_KEY', KEY);
    vi.stubEnv('OTP_DELIVERY', 'mock');
    await service().issue(SMS, { ip: '203.0.113.1', id: 'user-1' });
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
    await expect(service().issue(SMS, { ip: '203.0.113.1' })).rejects.toThrow('Too many codes');
    expect(redis.expire).not.toHaveBeenCalled();

    redis.incr.mockResolvedValue(1);
    redis.set.mockResolvedValue(null);
    redis.pttl.mockResolvedValue(42_100);
    const refused = await service()
      .issue(SMS)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HttpException);
    expect((refused as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect((refused as HttpException).message).toBe('Wait 43 seconds before asking for another code.');
  });

  it('sends no code when Redis cannot count', async () => {
    vi.stubEnv('OTP_CODE_KEY', KEY);
    vi.stubEnv('OTP_DELIVERY', 'mock');
    redis.set.mockRejectedValue(new Error('redis down'));
    await expect(service().issue(SMS)).rejects.toThrow('Codes cannot be sent right now');
    redis.set.mockRejectedValue('not an error');
    await expect(service().issue(SMS)).rejects.toThrow('Codes cannot be sent right now');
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
    await service().issue(SMS);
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
