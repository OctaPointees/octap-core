import { afterEach, describe, expect, it, vi } from 'vitest';
import { applicationEmail, returnedEmail } from '#domain/identity/application-email.js';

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
});
