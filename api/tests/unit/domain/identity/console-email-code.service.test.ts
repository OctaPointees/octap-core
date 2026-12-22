import { describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type { ConsoleIdentity } from '@octap/contracts';
import { ConsoleEmailCodeService, maskEmail } from '#domain/identity/console-email-code.service.js';
import {
  EMAIL_CODE_CHANGES,
  emailCodeChangeOf,
  emailCodeEntryOf,
  emailCodeNeeded,
  emailCodeOnlyInConsole,
  onlyInConsole,
  aiRefusalOf,
} from '#domain/identity/email-code-changes.js';
import type { OneTimeCodesService } from '#domain/otp/one-time-codes.service.js';
import type { AuditRepository } from '#infra/db/repositories/audit.repository.js';

const ORG = 'a1b2c3d4-0000-4000-8000-000000000001';
const identity = {
  user: { id: 'user-1', email: 'Minh@Example.com' },
  organizations: [{ organizationId: ORG, name: 'Tiệm Bánh Mai', persona: 'BUSINESS_DEVELOPER' }],
} as unknown as ConsoleIdentity;

function setup(verified = true) {
  const codes = {
    issue: vi.fn(async () => ({
      id: 'c',
      expiresAt: new Date('2026-12-13T10:05:00Z'),
      resendAfter: new Date('2026-12-13T10:01:00Z'),
    })),
    verify: vi.fn(async () => verified),
  };
  const redis = { set: vi.fn(async () => 'OK'), exists: vi.fn(async () => 1) };
  const audit = { recordEmailCodeVerified: vi.fn(async () => undefined) };
  const service = new ConsoleEmailCodeService(
    codes as unknown as OneTimeCodesService,
    redis as unknown as Redis,
    audit as unknown as AuditRepository,
  );
  return { service, codes, redis, audit };
}

describe('ConsoleEmailCodeService', () => {
  it('sends the code to the user’s own sign-in email, for any member of the business', async () => {
    const { service, codes } = setup();
    await expect(service.send(identity, ORG, 'vi', '10.0.0.1')).resolves.toEqual({
      sentTo: 'M***@Example.com',
      expiresAt: '2026-12-13T10:05:00.000Z',
      resendAfter: '2026-12-13T10:01:00.000Z',
    });
    expect(codes.issue).toHaveBeenCalledWith(
      // Bound to the business: a code asked for here opens no other.
      {
        channel: 'EMAIL',
        destination: 'minh@example.com',
        purpose: 'SENSITIVE_CHANGE',
        scope: `organization:${ORG.toLowerCase()}`,
      },
      {
        template: 'otp.sensitive_change',
        locale: 'vi',
        organizationName: 'Tiệm Bánh Mai',
        recipientEmail: identity.user.email,
      },
      { id: 'user-1', ip: '10.0.0.1' },
    );
    await expect(service.send(identity, 'another-org', 'vi')).rejects.toThrow('Organization access required');
  });

  it('opens a 30-minute window per session and business for a right code, and audits it', async () => {
    const { service, redis, audit } = setup();
    const before = Date.now();
    const { verifiedUntil } = await service.verify(
      { identity, sessionId: 'secret-session' },
      ORG.toUpperCase(),
      '123456',
    );
    expect(Date.parse(verifiedUntil) - before).toBeGreaterThanOrEqual(30 * 60_000);
    const [key, , , ttl] = redis.set.mock.calls[0] as unknown as [string, string, string, number];
    expect(key).toMatch(new RegExp(`^email-code:session:[0-9a-f]{64}:${ORG}$`));
    expect(key).not.toContain('secret-session');
    expect(ttl).toBe(30 * 60_000);
    expect(audit.recordEmailCodeVerified).toHaveBeenCalledWith(ORG, 'user-1');

    await service.verify({ identity }, ORG, '123456');
    expect((redis.set.mock.calls[1] as unknown as string[])[0]).toBe(`email-code:user:user-1:${ORG}`);
  });

  it('refuses a wrong code, a code that isn’t text, and someone outside the business', async () => {
    const { service, redis, audit } = setup(false);
    await expect(service.verify({ identity }, ORG, '000000')).rejects.toThrow('wrong or has expired');
    await expect(service.verify({ identity }, ORG, 123456)).rejects.toThrow('6-digit code');
    await expect(service.verify({ identity }, 'another-org', '000000')).rejects.toThrow('Organization access');
    expect(redis.set).not.toHaveBeenCalled();
    expect(audit.recordEmailCodeVerified).not.toHaveBeenCalled();
  });

  it('tells whether a window is open', async () => {
    const { service, redis } = setup();
    await expect(service.isOpen({ identity, sessionId: 's' }, ORG)).resolves.toBe(true);
    redis.exists.mockResolvedValueOnce(0);
    await expect(service.isOpen({ identity }, ORG)).resolves.toBe(false);
  });

  it('masks an address that has nothing before the @', () => {
    expect(maskEmail('@example.com')).toBe('***');
    expect(maskEmail('no-at-sign')).toBe('***');
  });
});

describe('emailCodeChangeOf', () => {
  const at = (path: string) => `/v1/console/organizations/${ORG}/${path}`;

  it('names each listed change, whatever the case or a trailing slash', () => {
    expect(emailCodeChangeOf('patch', at('members/m-1'), ORG, { status: 'BLOCKED' })).toBe(
      'blocking or unblocking a member',
    );
    expect(emailCodeChangeOf('PUT', at('Members/M-1/Level/'), ORG, {})).toBe("setting a member's level by hand");
    expect(
      emailCodeChangeOf('POST', at('change-requests'), ORG.toUpperCase(), { requestType: 'PROGRAM_CAP_CHANGE' }),
    ).toBe('changing the budget cap');
    expect(emailCodeChangeOf('POST', at('change-requests'), ORG, { requestType: 'PROVISION_PROGRAM' })).toBe(
      'setting up the loyalty program',
    );
    expect(emailCodeChangeOf('PATCH', at('staff/u-1'), ORG, { status: 'ACTIVE' })).toBe(
      'giving a staff member access again',
    );
    // Inviting an Owner asks for a code; inviting a Developer is listed but needs none in the console.
    expect(emailCodeChangeOf('POST', at('invitations'), ORG, { email: 'a@b.co', persona: 'BUSINESS_OWNER' })).toBe(
      'inviting an Owner',
    );
    expect(emailCodeChangeOf('POST', at('invitations'), ORG, { email: 'a@b.co' })).toBe('inviting a staff member');
    // Any API key, live or sandbox, is listed (never through an AI app) but needs no code in the console.
    for (const environment of [undefined, 'LIVE', 'SANDBOX'])
      expect(emailCodeChangeOf('POST', at('api-credentials'), ORG, { name: 'POS', environment })).toBe(
        'creating an API key',
      );
    expect(emailCodeEntryOf('POST', at('api-credentials'), ORG, { name: 'POS', environment: 'LIVE' })).toMatchObject({
      noCodeInConsole: true,
    });
    expect(EMAIL_CODE_CHANGES.length).toBeGreaterThanOrEqual(15);
  });

  it('leaves everything else alone', () => {
    expect(emailCodeChangeOf('PATCH', at('members/m-1'), ORG, { metadata: {} })).toBeUndefined();
    expect(emailCodeChangeOf('PATCH', at('members/m-1'), ORG, null)).toBeUndefined();
    expect(emailCodeChangeOf('PATCH', at('members/m-1'), ORG, ['status'])).toBeUndefined();
    expect(emailCodeChangeOf('POST', at('change-requests'), ORG, { requestType: 'BUDGET_TOP_UP' })).toBeUndefined();
    expect(emailCodeChangeOf('PATCH', at('staff/u-1'), ORG, { status: 'SUSPENDED' })).toBeUndefined();
    expect(emailCodeChangeOf('PATCH', at('api-credentials/k-1'), ORG, { name: 'x' })).toBeUndefined();
    expect(emailCodeChangeOf('GET', at('membership'), ORG, {})).toBeUndefined();
    expect(emailCodeChangeOf('PUT', at('membership/extra'), ORG, {})).toBeUndefined();
    expect(emailCodeChangeOf('PUT', `/v1/console/organizations/other/membership`, ORG, {})).toBeUndefined();
    expect(emailCodeChangeOf(undefined, at('membership'), ORG, {})).toBeUndefined();
    expect(emailCodeChangeOf('PUT', undefined, ORG, {})).toBeUndefined();
  });

  it('says what to do instead', () => {
    expect(emailCodeNeeded('ending a campaign')).toBe(
      'Ending a campaign needs a code from your sign-in email first. Nothing was changed.',
    );
    expect(emailCodeOnlyInConsole('closing the organization')).toContain('Do it in the OctaP console.');
    expect(onlyInConsole('ending a campaign')).toBe(
      "Ending a campaign can't be done through an AI app. Do it in the OctaP console.",
    );
  });

  it('refuses an AI app every listed change, naming a code only where the console asks for one', () => {
    const at = (path: string) => `/v1/console/organizations/${ORG}/${path}`;
    expect(aiRefusalOf('POST', at('transactions/t-1/reverse'), ORG, {})).toBe(
      emailCodeOnlyInConsole('reversing a transaction'),
    );
    // The same reversal from a dispute asks for the code too (Hiếu 2026-12-22).
    expect(aiRefusalOf('POST', at('disputes/d-1/credit'), ORG, {})).toBe(
      emailCodeOnlyInConsole("fixing a member's dispute"),
    );
    // No code in the console since 2026-12-22, but still never through an AI app.
    for (const [method, path, body, name] of [
      ['PATCH', 'members/m-1', { status: 'BLOCKED' }, 'blocking or unblocking a member'],
      ['PUT', 'members/m-1/level', { levelId: 'l-1' }, "setting a member's level by hand"],
      ['DELETE', 'members/m-1/level/manual', {}, "removing a member's level set by hand"],
      ['PUT', 'membership', {}, 'changing the membership levels'],
      ['PUT', 'sign-in-profile-fields', {}, 'changing what the sign-in page asks customers'],
      ['POST', 'campaigns/c-1/end', {}, 'ending a campaign'],
      ['POST', 'campaigns/c-1/archive', {}, 'archiving a campaign'],
      ['POST', 'webhooks/endpoints', {}, 'adding a webhook endpoint'],
      ['POST', 'webhooks/endpoints/w-1/rotate-secret', {}, "changing a webhook endpoint's secret"],
      ['POST', 'exports', {}, 'exporting a CSV'],
      ['POST', 'export-jobs', {}, 'exporting a file'],
      ['PUT', 'sign-in-origins', {}, 'changing which sites may host the sign-in popup'],
      ['POST', 'api-credentials', { name: 'POS' }, 'creating an API key'],
    ] as const) {
      expect(emailCodeEntryOf(method, at(path), ORG, body)?.noCodeInConsole, path).toBe(true);
      expect(aiRefusalOf(method, at(path), ORG, body), path).toBe(onlyInConsole(name));
    }
    expect(aiRefusalOf('PATCH', at('members/m-1'), ORG, { metadata: {} })).toBeUndefined();
  });

  it('marks a member’s level as the Owner’s, so a Business Developer is refused, not asked for a code', () => {
    const member = `/v1/console/organizations/${ORG}/members/m-1`;
    // Blocking or unblocking is an Owner's or a Developer's (role gaps, Hiếu 2026-12-21).
    const block = emailCodeEntryOf('PATCH', member, ORG, { status: 'BLOCKED' });
    expect(block?.name).toBe('blocking or unblocking a member');
    expect(block?.ownerOnly).toBeUndefined();
    for (const [method, path, body] of [
      ['PUT', `${member}/level`, { levelId: 'l-1' }],
      ['DELETE', `${member}/level/manual`, {}],
    ] as const)
      expect(emailCodeEntryOf(method, path, ORG, body)?.ownerOnly, `${method} ${path}`).toBe(true);
  });
});
