import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applicationEmail,
  emailApplicationDecision,
  emailCertificateReturned,
  returnedEmail,
} from '#domain/identity/application-email.js';
import type { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import type { OrganizationVerificationsRepository } from '#infra/db/repositories/organization-verifications.repository.js';
import type { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';

const context = {
  to: 'owner@example.com',
  applicantName: 'Nguyễn Văn An',
  organizationId: '00000000-0000-4000-8000-000000000001',
  organizationName: 'Trà Sữa An',
  approved: true,
};

describe('the applicant’s email once their application is decided', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('says an approved organization’s console is open, with the link when set', () => {
    vi.stubEnv('BUSINESS_CONSOLE_URL', 'https://dash.octap.example/');
    const { subject, text } = applicationEmail(context);
    expect(subject).toBe('Trà Sữa An is approved on OctaP / Trà Sữa An đã được OctaP duyệt');
    expect(text).toContain('Hello Nguyễn Văn An,');
    expect(text).toContain('Xin chào Nguyễn Văn An,');
    expect(text).toContain('https://dash.octap.example');
  });

  it('says a rejection in general words, in both languages', () => {
    const { subject, text } = applicationEmail({ ...context, approved: false });
    expect(subject).toBe('Trà Sữa An was not approved on OctaP / Trà Sữa An chưa được OctaP duyệt');
    expect(text).toContain("did not meet OctaP's verification requirements");
    expect(text).toContain('hồ sơ chưa đáp ứng yêu cầu xác minh của OctaP');
    expect(text).not.toMatch(/send a new application|gửi đơn mới/);
    expect(text).not.toMatch(/Reason:|Lý do:/);
  });

  it('greets no one when the applicant has no name', () => {
    vi.stubEnv('BUSINESS_CONSOLE_URL', '');
    const { text } = applicationEmail({ ...context, applicantName: null });
    expect(text.startsWith('OctaP approved Trà Sữa An.')).toBe(true);
    expect(text).not.toContain('https://');
  });

  it('tells the person whose certificate was sent back what to correct, papers named when sent', () => {
    vi.stubEnv('BUSINESS_CONSOLE_URL', 'https://dash.octap.example');
    const returned = {
      to: 'a@example.com',
      name: 'An',
      organizationId: 'org',
      organizationName: 'An Co',
      reason: 'Blurry',
    };
    const alone = returnedEmail({ ...returned, withPapers: false });
    expect(alone.subject).toBe('Documents for An Co need correcting / Giấy tờ của An Co cần sửa');
    expect(alone.text).toContain('OctaP sent back the business registration certificate of An Co.');
    expect(alone.text).toContain('Lý do: Blurry');
    expect(alone.text).toContain('https://dash.octap.example');
    expect(returnedEmail({ ...returned, withPapers: true }).text).toContain(
      'business registration certificate and authorization papers',
    );
  });

  it('names no one, no reason and no link when there are none', () => {
    vi.stubEnv('BUSINESS_CONSOLE_URL', '');
    const { text } = returnedEmail({
      to: 'a@example.com',
      name: null,
      organizationId: 'org',
      organizationName: 'An Co',
      reason: null,
      withPapers: false,
    });
    expect(text.startsWith('OctaP sent back the business registration certificate of An Co.')).toBe(true);
    expect(text).not.toMatch(/Hello|Xin chào|Reason:|Lý do:|https:\/\//);
  });
});

describe('queuing the applicant’s emails', () => {
  afterEach(() => vi.unstubAllEnvs());
  const mailEnv = () => {
    for (const [name, value] of Object.entries({
      SMTP_HOST: 'smtp.example',
      SMTP_PORT: '587',
      SMTP_USER: 'u',
      SMTP_PASSWORD: 'p',
      MAIL_FROM: 'OctaP <no-reply@example.com>',
      OUTBOUND_EMAIL_KEY: 'k',
    }))
      vi.stubEnv(name, value);
  };
  const outbound = () => {
    const tryNow = vi.fn(async () => undefined);
    const compose = vi.fn(() => ({}));
    return { service: { tryNow, compose } as unknown as OutboundEmailsService, tryNow, compose };
  };

  it('queues nothing while email is not set up', async () => {
    const queueApplicationEmail = vi.fn();
    const emails = outbound();
    await emailApplicationDecision(
      { queueApplicationEmail } as unknown as ConsoleOrganizationsRepository,
      emails.service,
      'request',
    );
    expect(queueApplicationEmail).not.toHaveBeenCalled();
  });

  it('tries a queued decision email at once, and nothing when none was queued or queuing failed', async () => {
    mailEnv();
    const emails = outbound();
    const queued = vi.fn(async () => 'email-1');
    await emailApplicationDecision(
      { queueApplicationEmail: queued } as unknown as ConsoleOrganizationsRepository,
      emails.service,
      'request',
    );
    expect(emails.tryNow).toHaveBeenCalledWith('email-1', expect.any(Number));
    emails.tryNow.mockClear();
    await emailApplicationDecision(
      { queueApplicationEmail: vi.fn(async () => null) } as unknown as ConsoleOrganizationsRepository,
      emails.service,
      'request',
    );
    await emailApplicationDecision(
      {
        queueApplicationEmail: vi.fn(async () => {
          throw new Error('down');
        }),
      } as unknown as ConsoleOrganizationsRepository,
      emails.service,
      'request',
    );
    expect(emails.tryNow).not.toHaveBeenCalled();
  });

  it('tries a queued sent-back email at once, and nothing when none was queued or queuing failed', async () => {
    const emails = outbound();
    const none = vi.fn();
    await emailCertificateReturned(
      { queueReturnedEmail: none } as unknown as OrganizationVerificationsRepository,
      emails.service,
      'org',
    );
    expect(none).not.toHaveBeenCalled();
    mailEnv();
    await emailCertificateReturned(
      { queueReturnedEmail: vi.fn(async () => 'email-2') } as unknown as OrganizationVerificationsRepository,
      emails.service,
      'org',
    );
    expect(emails.tryNow).toHaveBeenCalledWith('email-2', expect.any(Number));
    emails.tryNow.mockClear();
    await emailCertificateReturned(
      { queueReturnedEmail: vi.fn(async () => null) } as unknown as OrganizationVerificationsRepository,
      emails.service,
      'org',
    );
    await emailCertificateReturned(
      {
        queueReturnedEmail: vi.fn(async () => {
          throw new Error('down');
        }),
      } as unknown as OrganizationVerificationsRepository,
      emails.service,
      'org',
    );
    expect(emails.tryNow).not.toHaveBeenCalled();
  });
});
