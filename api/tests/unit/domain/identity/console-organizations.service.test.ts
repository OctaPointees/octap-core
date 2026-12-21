import { describe, expect, it, vi } from 'vitest';
import {
  ConsoleOrganizationsService,
  ONBOARDING_CHECKS_PER_MINUTE,
  TAX_ID_LOOKUPS_PER_MINUTE,
} from '#domain/identity/console-organizations.service.js';
import { ConsoleConflictError } from '#infra/db/repositories/console-access.js';
import type { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import type { BusinessRegistryClient } from '#infra/clients/vietqr/business-registry.client.js';
import type { WebsiteProbeClient } from '#infra/clients/web/website-probe.client.js';

/** The register: by default every tax ID is an operating company. */
const operating = () =>
  vi.fn().mockResolvedValue({
    found: true,
    business: { taxId: '0100109106', name: 'REGISTERED NAME', address: 'Hà Nội', status: 'NNT đang hoạt động' },
  });
const registry = (lookup: BusinessRegistryClient['lookup'] = operating()) =>
  ({ lookup }) as unknown as BusinessRegistryClient;
const unreachable = () => registry(vi.fn().mockResolvedValue(null));

/** The account may apply: a verified phone, room under its limit. */
const ready = () => vi.fn().mockResolvedValue(undefined);

const probe = (problem: WebsiteProbeClient['problem'] = vi.fn().mockResolvedValue(null)) =>
  ({ problem }) as unknown as WebsiteProbeClient;

const household = {
  name: 'Tiệm Bánh Mì',
  slug: 'tiem-banh-mi',
  organizationType: 'INDIVIDUAL_HOUSEHOLD',
  representativeName: 'Nguyễn Văn A',
  nationalId: '001234567890',
  website: 'https://example.vn',
  termsUrl: 'https://example.vn/terms',
  description: 'Bánh mì',
};
const company = {
  name: 'Viettel Store',
  slug: 'viettel-store',
  organizationType: 'COMPANY',
  taxId: '0100109106',
  legalName: 'Typed name',
  representativeName: 'Trần Thị B',
  termsUrl: 'https://example.vn/terms',
  description: 'Điện thoại',
  website: 'https://example.vn',
};

describe('ConsoleOrganizationsService', () => {
  it('does not hide unexpected persistence failures as permission errors', async () => {
    const failure = new Error('Database unavailable');
    const repository = { applications: vi.fn().mockRejectedValue(failure) };
    const service = new ConsoleOrganizationsService(
      repository as unknown as ConsoleOrganizationsRepository,
      {} as never,
      registry(),
      probe(),
    );
    await expect(service.applications('user')).rejects.toBe(failure);
  });
  it('rejects missing/oversized profile fields and invalid invitation inputs before persistence', async () => {
    const repository = {} as ConsoleOrganizationsRepository;
    const service = new ConsoleOrganizationsService(repository, {} as never, registry(), probe());
    for (const input of [{ name: ' ' }, { name: 'x'.repeat(161) }, { name: 'Business', taxId: false }]) {
      expect(() => service.profile('user', 'org', input)).toThrow('Invalid');
    }
    for (const input of [
      { email: 12 },
      { email: 'bad address@example.com' },
      { email: 'x'.repeat(255) + '@example.com' },
      { email: 'dev@example.com', persona: 'OWNER' },
      { email: 'dev@example.com', persona: 'STAFF' },
    ]) {
      expect(() => service.invite('user', 'org', input)).toThrow('valid email');
    }
    for (const input of [
      {},
      { status: 'DELETED' },
      { persona: 'OWNER' },
      { status: 'SUSPENDED', persona: 'BUSINESS_OWNER' },
    ]) {
      expect(() => service.staffAccess('user', 'org', 'target', input)).toThrow('Send one change');
    }
  });

  it('leaves the household CCCD to the repository, and sets no typed representative for a company', async () => {
    const apply = vi
      .fn()
      .mockResolvedValue({ id: 'request', organizationId: 'org', verificationStatus: 'NOT_VERIFIED' });
    const service = new ConsoleOrganizationsService(
      { apply, requireApplicantReady: ready() } as unknown as ConsoleOrganizationsRepository,
      {} as never,
      registry(),
      probe(),
    );
    // Without a CCCD the repository decides: a verified owner's own one is used.
    await service.apply('user', { ...household, nationalId: undefined });
    expect(apply.mock.calls.at(-1)?.[1]).toMatchObject({ representativeName: 'Nguyễn Văn A', nationalId: undefined });
    // A company's legal representative is the account holder: what was typed is not kept.
    await service.apply('user', company);
    expect(apply.mock.calls.at(-1)?.[1].representativeName).toBeUndefined();
    await expect(service.apply('user', { ...company, website: 'http://example.vn' })).rejects.toThrow('https');
  });

  it('opens the website and terms pages, and wants the terms on the website’s domain', async () => {
    const apply = vi
      .fn()
      .mockResolvedValue({ id: 'request', organizationId: 'org', verificationStatus: 'NOT_VERIFIED' });
    const requireIdentifiersFree = vi.fn().mockResolvedValue(undefined);
    const repository = {
      apply,
      requireIdentifiersFree,
      requireApplicantReady: ready(),
    } as unknown as ConsoleOrganizationsRepository;
    const problem = vi.fn().mockResolvedValue(null);
    await new ConsoleOrganizationsService(repository, {} as never, registry(), probe(problem)).apply('user', company);
    expect(problem.mock.calls).toEqual([
      ['https://example.vn/', 'The website'],
      ['https://example.vn/terms', 'The terms of use page'],
    ]);
    await expect(
      new ConsoleOrganizationsService(repository, {} as never, registry(), probe()).apply('user', {
        ...company,
        termsUrl: 'https://other.vn/terms',
      }),
    ).rejects.toThrow('same domain');
    const empty = probe(vi.fn().mockImplementation(async (_url: string, label: string) => `${label} has no content`));
    await expect(
      new ConsoleOrganizationsService(repository, {} as never, registry(), empty).apply('user', household),
    ).rejects.toThrow('The website has no content');
    const service = new ConsoleOrganizationsService(repository, {} as never, registry(), probe());
    await expect(
      service.applicationCheck('user', {
        termsUrl: 'https://shop.example.vn/terms',
        website: 'https://www.example.vn',
      }),
    ).resolves.toEqual({
      ok: true,
    });
    await expect(service.applicationCheck('user', {})).rejects.toThrow('terms of use');
    const links = { termsUrl: 'https://example.vn/terms', website: 'https://example.vn' };
    await expect(service.applicationCheck('user', { ...links, nationalId: '123' })).rejects.toThrow('12 digits');
    await expect(service.applicationCheck('user', { ...links, taxId: '!' })).rejects.toThrow('Invalid tax ID');
    await service.applicationCheck('user', { ...links, taxId: ' 0100109106 ', nationalId: '001234567890' });
    expect(requireIdentifiersFree).toHaveBeenLastCalledWith('user', {
      taxId: '0100109106',
      nationalId: '001234567890',
    });
    await expect(service.applicationCheck('user', { termsUrl: 'https://a.vn/terms' })).rejects.toThrow(
      'Add your website',
    );
    await expect(service.apply('user', { ...household, website: '' })).rejects.toThrow('Add your website');
    await expect(
      service.applicationCheck('user', { termsUrl: 'https://a.vn/t', website: 'https://b.vn' }),
    ).rejects.toThrow('same domain');
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('takes a company’s name and address from the national register, and refuses an unknown tax ID', async () => {
    const apply = vi.fn().mockResolvedValue({ id: 'request', organizationId: 'org' });
    const repository = { apply, requireApplicantReady: ready() } as unknown as ConsoleOrganizationsRepository;
    const found = vi.fn().mockResolvedValue({
      found: true,
      business: { taxId: '0100109106', name: 'REGISTERED NAME', address: 'Hà Nội', status: null },
    });
    await expect(
      new ConsoleOrganizationsService(repository, {} as never, registry(found), probe()).apply('user', company),
    ).resolves.toEqual({
      id: 'request',
      organizationId: 'org',
    });
    expect(found).toHaveBeenCalledWith('0100109106');
    expect(apply.mock.calls[0][1]).toMatchObject({
      legalName: 'REGISTERED NAME',
      address: 'Hà Nội',
      website: 'https://example.vn/',
    });

    const missing = registry(vi.fn().mockResolvedValue({ found: false }));
    await expect(
      new ConsoleOrganizationsService(repository, {} as never, missing, probe()).apply('user', company),
    ).rejects.toThrow('not in the national business register');
    // The register unreachable: the application goes in with no name or address (none typed is
    // kept), for a System Admin to fill in from the register before approving it.
    await new ConsoleOrganizationsService(repository, {} as never, unreachable(), probe()).apply('user', {
      ...company,
      legalName: 'TYPED NAME',
      address: 'Typed Street',
    });
    expect(apply.mock.calls.at(-1)?.[1]).toMatchObject({
      legalName: undefined,
      address: undefined,
      taxId: '0100109106',
    });
    const calls = apply.mock.calls.length;
    // A company sends only its tax ID: no name typed is needed.
    await new ConsoleOrganizationsService(repository, {} as never, registry(), probe()).apply('user', {
      ...company,
      legalName: undefined,
    });
    expect(apply.mock.calls.length).toBe(calls + 1);
  });

  it('never keeps a typed address: the register’s, or none', async () => {
    const apply = vi.fn().mockResolvedValue({ id: 'request', organizationId: 'org' });
    const repository = { apply, requireApplicantReady: ready() } as unknown as ConsoleOrganizationsRepository;
    await new ConsoleOrganizationsService(repository, {} as never, registry(), probe()).apply('user', {
      ...company,
      address: '1 Lê Lợi',
    });
    expect(apply.mock.calls.at(-1)?.[1]).toMatchObject({ address: 'Hà Nội' });
    const noAddress = vi.fn().mockResolvedValue({
      found: true,
      business: { taxId: '0100109106', name: 'REGISTERED NAME', address: null, status: null },
    });
    await new ConsoleOrganizationsService(repository, {} as never, registry(noAddress), probe()).apply('user', {
      ...company,
      address: '1 Lê Lợi',
    });
    expect(apply.mock.calls.at(-1)?.[1]).toMatchObject({ legalName: 'REGISTERED NAME', address: undefined });
  });
  it('sets and checks the website on the profile, and never clears it', async () => {
    const profile = vi.fn().mockResolvedValue(undefined);
    const organization = vi.fn().mockResolvedValue({ website: null, termsUrl: 'https://example.vn/terms' });
    const service = new ConsoleOrganizationsService(
      { profile, organization } as unknown as ConsoleOrganizationsRepository,
      {} as never,
      registry(),
      probe(),
    );
    await expect(service.profile('user', 'org', { website: 'https://example.vn' })).resolves.toEqual({ updated: true });
    expect(profile.mock.calls.at(-1)?.[2]).toEqual({ website: 'https://example.vn/' });
    for (const cleared of [null, ''])
      expect(() => service.profile('user', 'org', { website: cleared })).toThrow('Add your website');
    expect(() => service.profile('user', 'org', { website: 'http://example.vn' })).toThrow('website');
    expect(() => service.profile('user', 'org', {})).toThrow('Send a name');
    // The terms stay on the website's domain.
    await expect(service.profile('user', 'org', { website: 'https://other.vn' })).rejects.toThrow('same domain');
  });

  it('lets only a company the register lists as operating apply, at the details step and at applying', async () => {
    const entry = (status: string | null) =>
      vi.fn().mockResolvedValue({
        found: true,
        business: {
          taxId: '0100109106',
          name: 'CÔNG TY',
          internationalName: null,
          shortName: null,
          address: null,
          status,
        },
      });
    const apply = vi.fn().mockResolvedValue({ id: 'r', organizationId: 'o', verificationStatus: 'NOT_VERIFIED' });
    const repository = {
      apply,
      requireApplicantReady: ready(),
      requireIdentifiersFree: vi.fn().mockResolvedValue(undefined),
    } as unknown as ConsoleOrganizationsRepository;
    const links = { termsUrl: 'https://example.vn/terms', website: 'https://example.vn' };
    for (const closed of [
      'NNT ngừng hoạt động và đã hoàn thành thủ tục chấm dứt hiệu lực MST',
      'NNT tạm nghỉ kinh doanh có thời hạn',
      'NNT không hoạt động tại địa chỉ đã đăng ký',
    ]) {
      const service = new ConsoleOrganizationsService(repository, {} as never, registry(entry(closed)), probe());
      await expect(service.apply('user', company)).rejects.toThrow(`“${closed}”: only an operating company`);
      await expect(service.applicationCheck('user', { ...links, taxId: '0100109106' })).rejects.toThrow(
        'only an operating company',
      );
    }
    expect(apply).not.toHaveBeenCalled();
    for (const open of ['NNT đang hoạt động (đã được cấp GCN ĐKT)', null]) {
      const service = new ConsoleOrganizationsService(repository, {} as never, registry(entry(open)), probe());
      await service.apply('user', company);
      await expect(service.applicationCheck('user', { ...links, taxId: '0100109106' })).resolves.toEqual({ ok: true });
    }
    const unknown = new ConsoleOrganizationsService(
      repository,
      {} as never,
      registry(vi.fn().mockResolvedValue({ found: false })),
      probe(),
    );
    await expect(unknown.applicationCheck('user', { ...links, taxId: '0100109106' })).rejects.toThrow(
      'not in the national business register',
    );
    // The register out of reach stops no one: a System Admin fills the company in later.
    await expect(
      new ConsoleOrganizationsService(repository, {} as never, unreachable(), probe()).applicationCheck('user', {
        ...links,
        taxId: '0100109106',
      }),
    ).resolves.toEqual({ ok: true });
  });

  it('checks the account may apply before asking the register or fetching a page, and limits lookups', async () => {
    const lookup = operating();
    const problem = vi.fn().mockResolvedValue(null);
    const refused = vi
      .fn()
      .mockRejectedValue(new ConsoleConflictError('Verify your phone number before applying for an organization'));
    const service = new ConsoleOrganizationsService(
      { apply: vi.fn(), requireApplicantReady: refused } as unknown as ConsoleOrganizationsRepository,
      {} as never,
      registry(lookup),
      probe(problem),
    );
    await expect(service.apply('user', company)).rejects.toThrow('Verify your phone number');
    expect(refused).toHaveBeenLastCalledWith('user', true);
    // The register lookup asks first too, but not for the phone and name: the form asks those after it.
    await expect(service.registeredBusiness('user', '0100109106')).rejects.toThrow('Verify your phone number');
    expect(refused).toHaveBeenLastCalledWith('user', false);
    expect(lookup).not.toHaveBeenCalled();
    expect(problem).not.toHaveBeenCalled();

    // Past the lookups' own allowance a minute: 429, with nothing asked of the register.
    let count = 0;
    const redis = { incr: vi.fn<(key: string) => Promise<number>>(async () => ++count), expire: vi.fn() };
    const limited = new ConsoleOrganizationsService(
      { requireApplicantReady: ready() } as unknown as ConsoleOrganizationsRepository,
      {} as never,
      registry(lookup),
      probe(),
      undefined,
      redis as never,
    );
    for (let i = 0; i < TAX_ID_LOOKUPS_PER_MINUTE; i++) await limited.registeredBusiness('user', '0100109106');
    await expect(limited.registeredBusiness('user', '0100109106')).rejects.toThrow('Too many checks');
    expect(lookup).toHaveBeenCalledTimes(TAX_ID_LOOKUPS_PER_MINUTE);
    // A bucket of its own: typing tax IDs leaves the details check its allowance.
    expect(redis.incr.mock.calls.every(([key]) => String(key).startsWith('ratelimit:onboarding-tax-id:user:'))).toBe(
      true,
    );
    expect(TAX_ID_LOOKUPS_PER_MINUTE).toBeGreaterThan(ONBOARDING_CHECKS_PER_MINUTE);
  });

  it('answers a tax ID lookup: the register’s entry, 404 when unknown, 503 when unreachable', async () => {
    const business = {
      taxId: '0100109106',
      name: 'X',
      internationalName: null,
      shortName: null,
      address: null,
      status: null,
    };
    const repository = { requireApplicantReady: ready() } as unknown as ConsoleOrganizationsRepository;
    const lookup = vi
      .fn()
      .mockResolvedValueOnce({ found: true, business })
      .mockResolvedValueOnce({ found: false })
      .mockResolvedValueOnce(null);
    const service = new ConsoleOrganizationsService(repository, {} as never, registry(lookup), probe());
    await expect(service.registeredBusiness('user', '0100109106')).resolves.toBe(business);
    await expect(service.registeredBusiness('user', '0100109106')).rejects.toThrow(
      'not in the national business register',
    );
    await expect(service.registeredBusiness('user', '0100109106')).rejects.toThrow('could not be reached');
    await expect(service.registeredBusiness('user', 'bad id!')).rejects.toThrow('Invalid tax ID');
  });

  it('lets a System Admin fill in a company from the register, once it answers', async () => {
    const registerTarget = vi.fn().mockResolvedValue({ taxId: '0100109106' });
    const fillFromRegister = vi.fn(async (_admin, _org, _tax, registered) => registered);
    const repository = { registerTarget, fillFromRegister } as unknown as ConsoleOrganizationsRepository;
    await expect(
      new ConsoleOrganizationsService(repository, {} as never, unreachable(), probe()).fillFromRegister('admin', 'org'),
    ).rejects.toThrow('still can’t be reached');
    expect(fillFromRegister).not.toHaveBeenCalled();
    await expect(
      new ConsoleOrganizationsService(
        repository,
        {} as never,
        registry(
          vi.fn().mockResolvedValue({
            found: true,
            business: {
              taxId: '0100109106',
              name: 'CÔNG TY',
              address: null,
              status: 'NNT tạm nghỉ kinh doanh có thời hạn',
            },
          }),
        ),
        probe(),
      ).fillFromRegister('admin', 'org'),
    ).rejects.toThrow('only an operating company');
    await expect(
      new ConsoleOrganizationsService(repository, {} as never, registry(), probe()).fillFromRegister('admin', 'org'),
    ).resolves.toMatchObject({ legalName: expect.any(String) });
    expect(fillFromRegister).toHaveBeenCalledWith(
      'admin',
      'org',
      '0100109106',
      expect.objectContaining({ legalName: expect.any(String) }),
    );
  });

  it('writes the invitation email with the link to the business console and when it stops working', async () => {
    vi.stubEnv('BUSINESS_CONSOLE_URL', 'https://dash.octap.example/');
    const { invitationEmail } = await import('#domain/identity/console-organizations.service.js');
    const context = {
      invitationId: 'i',
      organizationId: 'o',
      organizationName: 'Thread & Co',
      inviterName: 'Lan',
      role: 'BUSINESS_DEVELOPER' as const,
      expiresAt: new Date('2026-12-19T10:00:00Z'),
    };
    const link = `https://dash.octap.example/?invitation=${'a'.repeat(64)}`;
    const email = invitationEmail(context, 'a'.repeat(64), 'dev@example.com', 'en');
    expect(email.subject).toBe('Lan invited you to Thread & Co on OctaP');
    expect(email.text).toContain('Lan invited you to join Thread & Co as a Business Developer.');
    expect(email.text).toContain(`Accept invitation: ${link}`);
    expect(email.text).toContain('The link expires on 19 Dec 2026.');
    expect(email.html).toContain(`href="${link}"`);
    expect(invitationEmail({ ...context, role: 'OWNER' }, 'a'.repeat(64), 'o@example.com', 'en').text).toContain(
      'as an Owner.',
    );
    const vietnamese = invitationEmail(context, 'a'.repeat(64), 'dev@example.com', 'vi');
    expect(vietnamese.subject).toBe('Lan mời bạn tham gia Thread & Co trên OctaP');
    expect(vietnamese.text).toContain('với vai trò Nhà phát triển.');
    vi.unstubAllEnvs();
  });
});
