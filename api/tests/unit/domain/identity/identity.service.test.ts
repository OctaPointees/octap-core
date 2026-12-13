import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { CustomerSignInResult } from '@octap/contracts';
import type { OneTimeCodesService } from '#domain/otp/one-time-codes.service.js';
import { IdentityService } from '#domain/identity/identity.service.js';
import { readCustomerToken, signCustomerToken } from '#domain/identity/customer-token.js';
import {
  EnrollmentRefusedError,
  PhoneTakenError,
  type IdentityRepository,
} from '#infra/db/repositories/identity.repository.js';
import { EnokiTokenRejectedError, type EnokiClient } from '#infra/clients/enoki/enoki.client.js';
import type { GoogleIdentityClient } from '#infra/clients/google/google-identity.client.js';
import { stub } from '../../../helpers/stub.js';

const KEY = Buffer.alloc(32, 7);
const ORG = '00000000-0000-4000-8000-000000000001';
const SHOP = 'https://shop.example';
const EPK = 'A'.repeat(44);
const NONCE = 'nonce-1';

type Repo = { [K in keyof IdentityRepository]?: unknown };

/** Just the Redis commands the service uses, in memory. */
function fakeRedis() {
  const data = new Map<string, string>();
  return {
    data,
    client: stub<Redis>({
      set: async (key: string, value: string) => void data.set(key, value),
      get: async (key: string) => data.get(key) ?? null,
      ttl: async (key: string) => (data.has(key) ? 600 : -2),
      getdel: async (key: string) => {
        const value = data.get(key) ?? null;
        data.delete(key);
        return value;
      },
    }),
  };
}

const activeOrg = (origins = [SHOP]) => ({
  findSignInOrganization: async () => ({ name: 'Shop', logoUrl: null, status: 'ACTIVE', signInOrigins: origins }),
});

function enoki(overrides: Record<string, unknown> = {}) {
  return {
    createZkLoginNonce: vi.fn(async () => ({
      nonce: NONCE,
      randomness: 'rand',
      epoch: 1,
      maxEpoch: 3,
      estimatedExpiration: Date.now() + 86_400_000,
    })),
    resolveZkLoginAddress: vi.fn(async () => ({ address: '0xabc', publicKey: 'pk', salt: 'salt' })),
    createZkLoginProof: vi.fn(async () => ({ proofPoints: { a: [], b: [], c: [] } })),
    ...overrides,
  };
}

const google = (nonce: string | undefined = NONCE) =>
  stub<GoogleIdentityClient>({
    verifyCustomer: vi.fn(async () => ({
      subject: 'sub',
      nonce,
      expiresAt: 0,
      email: null,
      fullName: null,
      avatarUrl: null,
    })),
  });

interface Options {
  enoki?: ReturnType<typeof enoki>;
  google?: GoogleIdentityClient;
  redis?: ReturnType<typeof fakeRedis>;
  codes?: Partial<OneTimeCodesService>;
}

function service(repo: Repo, options: Options = {}) {
  return new IdentityService(
    stub<IdentityRepository>(repo),
    (options.enoki ?? enoki()) as unknown as EnokiClient,
    options.google ?? google(),
    stub<OneTimeCodesService>(options.codes ?? {}),
    (options.redis ?? fakeRedis()).client,
  );
}

beforeEach(() => {
  vi.stubEnv('CUSTOMER_GOOGLE_CLIENT_ID', 'customer-client');
  vi.stubEnv('CUSTOMER_TOKEN_SIGNING_KEY', KEY.toString('base64'));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('IdentityService.startSignIn', () => {
  const start = (identity: IdentityService, overrides: Record<string, unknown> = {}) =>
    identity.startSignIn({ organizationId: ORG, origin: SHOP, ephemeralPublicKey: EPK, ...overrides });

  it('holds the request for the page, with the nonce for the merchant page key', async () => {
    const redis = fakeRedis();
    const chain = enoki();
    const view = await start(service(activeOrg(), { enoki: chain, redis }));

    expect(chain.createZkLoginNonce).toHaveBeenCalledWith({ ephemeralPublicKey: EPK, additionalEpochs: 0 });
    expect(view).toEqual({
      requestId: expect.any(String),
      organizationName: 'Shop',
      organizationLogoUrl: null,
      googleClientId: 'customer-client',
      nonce: NONCE,
      origin: SHOP,
      profileFields: [],
    });
    const [[key, value]] = [...redis.data];
    expect(key).not.toContain(view.requestId);
    expect(JSON.parse(value)).toMatchObject({
      organizationId: ORG,
      origin: SHOP,
      ephemeralPublicKey: EPK,
      randomness: 'rand',
    });
  });

  it('tells the page which details the organization asks a new customer for', async () => {
    const view = await start(
      service({
        findSignInOrganization: async () => ({
          name: 'Shop',
          logoUrl: null,
          status: 'ACTIVE',
          signInOrigins: [SHOP],
          signInProfileFields: ['DATE_OF_BIRTH', 'ADDRESS'],
        }),
      }),
    );
    expect(view.profileFields).toEqual(['DATE_OF_BIRTH', 'ADDRESS']);
  });

  it.each([
    ['a path', `${SHOP}/checkout`],
    ['plain http', 'http://shop.example'],
    ['nothing', undefined],
  ])('refuses an origin with %s', async (_name, origin) => {
    await expect(start(service(activeOrg()), { origin })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a key that is not a Sui public key', async () => {
    await expect(start(service(activeOrg()), { ephemeralPublicKey: 'not a key' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('turns a key Enoki cannot read into a 400, and lets other Enoki failures through', async () => {
    const unreadable = enoki({
      createZkLoginNonce: vi.fn(async () => {
        throw new Error('Invalid public key');
      }),
    });
    await expect(start(service(activeOrg(), { enoki: unreadable }))).rejects.toBeInstanceOf(BadRequestException);

    const failure = new Error('Enoki is down');
    const down = enoki({
      createZkLoginNonce: vi.fn(async () => {
        throw failure;
      }),
    });
    await expect(start(service(activeOrg(), { enoki: down }))).rejects.toBe(failure);
  });

  it('refuses a page the organization did not allow, before asking Enoki', async () => {
    const chain = enoki();
    await expect(start(service(activeOrg(['https://other.example']), { enoki: chain }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(chain.createZkLoginNonce).not.toHaveBeenCalled();
  });

  it('refuses a missing or inactive organization', async () => {
    await expect(start(service({ findSignInOrganization: async () => undefined }))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const suspended = {
      findSignInOrganization: async () => ({ name: 'S', logoUrl: null, status: 'SUSPENDED', signInOrigins: [SHOP] }),
    };
    await expect(start(service(suspended))).rejects.toBeInstanceOf(ConflictException);
  });

  it('answers 503 until the Google client is configured', async () => {
    vi.stubEnv('CUSTOMER_GOOGLE_CLIENT_ID', ' ');
    await expect(start(service(activeOrg()))).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('answers 503 until customer sign-in is configured', async () => {
    vi.stubEnv('CUSTOMER_TOKEN_SIGNING_KEY', '');
    await expect(start(service(activeOrg()))).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

/** An existing customer's sign-in finishes at once; the phone step is in the integration spec. */
const completeAs = (identity: IdentityService, requestId: unknown, credential: unknown) =>
  identity.completeSignIn(requestId, credential) as Promise<CustomerSignInResult>;

describe('IdentityService.completeSignIn', () => {
  const customer = {
    id: 'end-user-1',
    status: 'ACTIVE',
    suiAddress: '0xabc',
    phoneNumber: '+84912345678',
    email: null,
    displayName: null,
    avatarUrl: null,
  };
  const enrolled: Repo = {
    ...activeOrg(),
    findCustomerBySuiAddress: async () => customer,
    findEnrollment: async () => ({ id: 'member-1' }),
  };

  async function started(repo: Repo, options: Options = {}) {
    const identity = service(repo, options);
    const { requestId } = await identity.startSignIn({ organizationId: ORG, origin: SHOP, ephemeralPublicKey: EPK });
    return { identity, requestId };
  }

  it('returns the customer, the proof for the page key and a token for this organization only', async () => {
    const chain = enoki();
    const { identity, requestId } = await started(enrolled, { enoki: chain });

    const result = await completeAs(identity, requestId, 'google-jwt');

    expect(chain.createZkLoginProof).toHaveBeenCalledWith({
      jwt: 'google-jwt',
      ephemeralPublicKey: EPK,
      randomness: 'rand',
      maxEpoch: 3,
    });
    expect(result.user).toEqual({ endUserId: 'end-user-1', memberId: 'member-1', suiAddress: '0xabc' });
    expect(result.signer).toMatchObject({ maxEpoch: 3, proof: { proofPoints: { a: [] } } });
    expect(JSON.stringify(result)).not.toContain('google-jwt');
    const claims = readCustomerToken(KEY, result.customerToken)!;
    expect(claims).toMatchObject({ aud: ORG, sub: 'end-user-1', mid: 'member-1', adr: '0xabc' });
    expect(claims.exp - claims.iat).toBe(3600);
  });

  it('never outlives the signing session', async () => {
    const expiresAt = Date.now() + 600_000;
    const chain = enoki({
      createZkLoginNonce: vi.fn(async () => ({
        nonce: NONCE,
        randomness: 'r',
        epoch: 1,
        maxEpoch: 3,
        estimatedExpiration: expiresAt,
      })),
    });
    const { identity, requestId } = await started(enrolled, { enoki: chain });

    const { customerToken } = await completeAs(identity, requestId, 'google-jwt');

    expect(readCustomerToken(KEY, customerToken)!.exp).toBe(Math.floor(expiresAt / 1000));
  });

  it('works once per request', async () => {
    const { identity, requestId } = await started(enrolled);
    await completeAs(identity, requestId, 'google-jwt');
    await expect(completeAs(identity, requestId, 'google-jwt')).rejects.toBeInstanceOf(NotFoundException);
    await expect(completeAs(identity, undefined, 'google-jwt')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a Google sign-in made for another request, before touching Enoki', async () => {
    const chain = enoki();
    const { identity, requestId } = await started(enrolled, { enoki: chain, google: google('other-nonce') });

    await expect(completeAs(identity, requestId, 'google-jwt')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(chain.resolveZkLoginAddress).not.toHaveBeenCalled();
  });

  it('refuses when the page was removed from the list during sign-in', async () => {
    let origins = [SHOP];
    const { identity, requestId } = await started({
      ...enrolled,
      findSignInOrganization: async () => ({ name: 'S', logoUrl: null, status: 'ACTIVE', signInOrigins: origins }),
    });
    origins = [];

    await expect(completeAs(identity, requestId, 'google-jwt')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('creates the customer and asks for the phone step on a first sign-in, joining no business yet', async () => {
    vi.stubEnv('OTP_DELIVERY', 'mock');
    vi.stubEnv('OTP_CODE_KEY', 'key');
    const createCustomer = vi.fn(async (params: { suiAddress: string }) => ({ ...customer, ...params }));
    const enroll = vi.fn();
    const redis = fakeRedis();
    const { identity, requestId } = await started(
      {
        ...activeOrg(),
        findCustomerBySuiAddress: async () => undefined,
        createCustomer,
        findEnrollment: async () => undefined,
        enroll,
      },
      { redis },
    );

    expect(await identity.completeSignIn(requestId, 'google-jwt')).toEqual({ phoneRequired: true, displayName: null });
    expect(createCustomer).toHaveBeenCalledWith({ suiAddress: '0xabc' });
    expect(enroll).not.toHaveBeenCalled();
    const [step] = [...redis.data.values()].map((value) => JSON.parse(value));
    expect(step).toMatchObject({ step: 'VERIFY', organizationId: ORG, endUserId: 'end-user-1', suiAddress: '0xabc' });
  });

  it('signs in the member a concurrent request created the customer for', async () => {
    const findCustomerBySuiAddress = vi
      .fn<() => Promise<typeof customer | undefined>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(customer);
    const { identity, requestId } = await started({
      ...activeOrg(),
      findCustomerBySuiAddress,
      createCustomer: async () => undefined,
      findEnrollment: async () => ({ id: 'member-winner' }),
    });

    expect((await completeAs(identity, requestId, 'jwt')).user.memberId).toBe('member-winner');
  });

  it('refuses a blocked customer', async () => {
    const { identity, requestId } = await started({
      ...enrolled,
      findCustomerBySuiAddress: async () => ({ ...customer, status: 'BLOCKED' }),
    });
    await expect(completeAs(identity, requestId, 'jwt')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a request without a Google sign-in', async () => {
    const { identity, requestId } = await started(enrolled);
    await expect(completeAs(identity, requestId, undefined)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it.each([
    ['removed', undefined, NotFoundException],
    ['suspended', { name: 'Shop', logoUrl: null, status: 'SUSPENDED', signInOrigins: [SHOP] }, ConflictException],
  ] as const)('refuses when the organization was %s during sign-in', async (_name, later, expected) => {
    let calls = 0;
    const { identity, requestId } = await started({
      ...enrolled,
      findSignInOrganization: async () =>
        calls++ === 0 ? { name: 'Shop', logoUrl: null, status: 'ACTIVE', signInOrigins: [SHOP] } : later,
    });
    await expect(completeAs(identity, requestId, 'jwt')).rejects.toBeInstanceOf(expected);
  });

  it('refuses to issue a token when the signing session already ended', async () => {
    const chain = enoki({
      createZkLoginNonce: vi.fn(async () => ({
        nonce: NONCE,
        randomness: 'r',
        epoch: 1,
        maxEpoch: 3,
        estimatedExpiration: Date.now() - 1000,
      })),
    });
    const { identity, requestId } = await started(enrolled, { enoki: chain });
    await expect(completeAs(identity, requestId, 'jwt')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('turns a token Enoki rejects into a 401 and writes nothing', async () => {
    const chain = enoki({
      resolveZkLoginAddress: vi.fn(async () => {
        throw new EnokiTokenRejectedError('jwt_error');
      }),
    });
    const { identity, requestId } = await started(
      { ...activeOrg(), createCustomer: () => expect.fail('should not create') },
      { enoki: chain },
    );
    await expect(completeAs(identity, requestId, 'jwt')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('lets another Enoki failure stay a 5xx', async () => {
    const failure = new Error('Enoki is down');
    const chain = enoki({
      createZkLoginProof: vi.fn(async () => {
        throw failure;
      }),
    });
    const { identity, requestId } = await started(enrolled, { enoki: chain });
    await expect(completeAs(identity, requestId, 'jwt')).rejects.toBe(failure);
  });
});

describe('IdentityService.verifySignInPhone', () => {
  const customer = { id: 'end-user-1', status: 'ACTIVE', suiAddress: '0xabc', email: null, avatarUrl: null };
  const PHONE = '+84912345678';
  const CONSENT = '2026-12-12T08:00:00.000Z';

  /** A customer new to the business, as far as the code: the step holds the number and what they typed. */
  async function waitingForCode(repo: Repo) {
    vi.stubEnv('OTP_DELIVERY', 'mock');
    vi.stubEnv('OTP_CODE_KEY', 'key');
    const redis = fakeRedis();
    const identity = service(
      {
        ...activeOrg(),
        findCustomerBySuiAddress: async () => customer,
        findCustomerById: async () => customer,
        findEnrollment: async () => undefined,
        phoneTakenAt: async () => false,
        ...repo,
      },
      { redis, codes: { verify: async () => true } },
    );
    const { requestId } = await identity.startSignIn({ organizationId: ORG, origin: SHOP, ephemeralPublicKey: EPK });
    await identity.completeSignIn(requestId, 'jwt');
    const [key, value] = [...redis.data].find(([k]) => k.includes(':phone:'))!;
    redis.data.set(
      key,
      JSON.stringify({
        ...JSON.parse(value),
        phoneNumber: PHONE,
        consentAt: CONSENT,
        displayName: 'Sam',
        profile: { occupation: 'Chef' },
      }),
    );
    return { identity, requestId };
  }

  it('joins the business with the verified number and what the customer typed', async () => {
    const enroll = vi.fn(async () => ({ id: 'member-new' }));
    const { identity, requestId } = await waitingForCode({ enroll });

    expect((await identity.verifySignInPhone(requestId, '123456')).user.memberId).toBe('member-new');
    expect(enroll).toHaveBeenCalledWith({
      organizationId: ORG,
      customerId: 'end-user-1',
      details: {
        displayName: 'Sam',
        phoneNumber: PHONE,
        phoneVerifiedAt: expect.any(Date),
        infoConsentAt: new Date(CONSENT),
        occupation: 'Chef',
      },
    });
  });

  it('gives the details to the membership another tab created, and signs in that member', async () => {
    const setMemberDetails = vi.fn(async () => undefined);
    const findEnrollment = vi
      .fn<() => Promise<{ id: string } | undefined>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue({ id: 'member-winner' });
    const { identity, requestId } = await waitingForCode({
      findEnrollment,
      enroll: async () => undefined,
      setMemberDetails,
    });

    expect((await identity.verifySignInPhone(requestId, '123456')).user.memberId).toBe('member-winner');
    expect(setMemberDetails).toHaveBeenCalledWith(ORG, 'end-user-1', expect.objectContaining({ phoneNumber: PHONE }));
  });

  it.each([
    ['ORGANIZATION_NOT_ACTIVE', new EnrollmentRefusedError('ORGANIZATION_NOT_ACTIVE'), ConflictException],
    ['CUSTOMER_NOT_ACTIVE', new EnrollmentRefusedError('CUSTOMER_NOT_ACTIVE'), ForbiddenException],
    ['a number taken meanwhile', new PhoneTakenError(), ConflictException],
  ] as const)('maps %s from the locked join', async (_name, failure, expected) => {
    const { identity, requestId } = await waitingForCode({
      enroll: async () => {
        throw failure;
      },
    });
    await expect(identity.verifySignInPhone(requestId, '123456')).rejects.toBeInstanceOf(expected);
  });

  it('lets an unexpected failure through', async () => {
    const failure = new Error('database is down');
    const { identity, requestId } = await waitingForCode({
      enroll: async () => {
        throw failure;
      },
    });
    await expect(identity.verifySignInPhone(requestId, '123456')).rejects.toBe(failure);
  });
});

describe('IdentityService.verifyCustomer', () => {
  const now = Math.floor(Date.now() / 1000);
  const token = (aud = ORG, exp = now + 600) =>
    signCustomerToken(KEY, { aud, sub: 'end-user-1', mid: 'member-1', adr: '0xabc', iat: now, exp });
  const repo: Repo = {
    findCustomerById: async () => ({ id: 'end-user-1', status: 'ACTIVE', suiAddress: '0xabc' }),
    findEnrollment: async () => ({ id: 'member-1', status: 'ACTIVE' }),
  };

  it('returns the member of the calling organization', async () => {
    await expect(service(repo).verifyCustomer(token(), ORG)).resolves.toEqual({
      endUserId: 'end-user-1',
      suiAddress: '0xabc',
      memberId: 'member-1',
      active: true,
    });
  });

  it('refuses a token issued for another organization', async () => {
    await expect(service(repo).verifyCustomer(token('another-org'), ORG)).rejects.toThrow(/another organization/);
  });

  it.each([
    ['expired', () => token(ORG, now - 1)],
    [
      'signed with another key',
      () => signCustomerToken(Buffer.alloc(32, 1), { aud: ORG, sub: 's', mid: 'm', adr: 'a', iat: now, exp: now + 60 }),
    ],
    ['a Google id_token', () => 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJ4In0.sig'],
  ])('refuses a token that is %s', async (_name, make) => {
    await expect(service(repo).verifyCustomer(make(), ORG)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('reports a blocked customer or a removed membership as inactive', async () => {
    const blocked = service({
      ...repo,
      findCustomerById: async () => ({ id: 'end-user-1', status: 'BLOCKED', suiAddress: '0xabc' }),
    });
    await expect(blocked.verifyCustomer(token(), ORG)).resolves.toMatchObject({ active: false });
    const removed = service({ ...repo, findEnrollment: async () => undefined });
    await expect(removed.verifyCustomer(token(), ORG)).resolves.toMatchObject({ memberId: null, active: false });
    const gone = service({ ...repo, findCustomerById: async () => undefined });
    await expect(gone.verifyCustomer(token(), ORG)).resolves.toEqual({
      endUserId: null,
      suiAddress: '0xabc',
      memberId: null,
      active: false,
    });
  });
});
