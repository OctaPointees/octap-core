import { describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Redis } from 'ioredis';
import { ApiKeyGuard } from '#infra/auth/api-key.guard.js';
import { hashApiKey } from '#infra/auth/api-key-hash.util.js';
import { Scopes, SCOPES_KEY } from '#infra/auth/scopes.decorator.js';
import { IS_PUBLIC_KEY, Public } from '#infra/auth/public.decorator.js';
import { SANDBOX_NOT_SUPPORTED, SANDBOX_SUPPORTED_KEY, SandboxSupported } from '#infra/auth/sandbox.decorator.js';
import { IdentityController } from '#api/rest/identity.controller.js';
import { CreditsController } from '#api/rest/credits.controller.js';
import { RewardsController } from '#api/rest/rewards.controller.js';
import { RATE_LIMIT_MAX_REQUESTS } from '#infra/auth/rate-limit.util.js';
import type { ApiCredentialsRepository } from '#infra/db/repositories/api-credentials.repository.js';
import { stub } from '../../../helpers/stub.js';
import { fakeRedis } from '../../../helpers/redis.js';
import { executionContext } from '../../../helpers/fixtures.js';
import type { LicensesRepository } from '#infra/db/repositories/licenses.repository.js';

const activeCredential = (overrides: Record<string, unknown> = {}) => ({
  id: 'cred-1',
  organizationId: 'org-1',
  organizationStatus: 'ACTIVE',
  status: 'ACTIVE',
  expiresAt: null,
  scopes: ['read', 'write'],
  ...overrides,
});

/** A license that allows everything, unless a test passes its own check. */
function licenses(requireFeature = vi.fn(async () => {})) {
  return stub<LicensesRepository>({ requireFeature });
}

function guard(credential: unknown, redis: Redis = fakeRedis(), touchLastUsed = vi.fn(async () => {})) {
  const repo = stub<ApiCredentialsRepository>({ findByKeyHash: async () => credential, touchLastUsed });
  return new ApiKeyGuard(repo, new Reflector(), redis, licenses());
}

/** Equivalent to writing the decorator on a controller method (no TS decorator syntax needed). */
function route(...decorators: MethodDecorator[]) {
  function handler() {}
  for (const decorate of decorators) {
    decorate(handler, 'handler', { value: handler });
  }
  return handler;
}

describe('ApiKeyGuard: authentication', () => {
  it('a valid key attaches the tenant context, touches lastUsedAt, and passes', async () => {
    const findByKeyHash = vi.fn(async (hash: string) =>
      hash === hashApiKey('octap_live_valid') ? activeCredential() : undefined,
    );
    const touchLastUsed = vi.fn(async () => {});
    const g = new ApiKeyGuard(
      stub<ApiCredentialsRepository>({ findByKeyHash, touchLastUsed }),
      new Reflector(),
      fakeRedis(),
      licenses(),
    );
    const ctx = executionContext({ headers: { authorization: 'Bearer octap_live_valid' } });

    expect(await g.canActivate(ctx)).toBe(true);
    expect(ctx.request.tenant).toEqual({ organizationId: 'org-1', credentialId: 'cred-1', scopes: ['read', 'write'] });
    expect(touchLastUsed).toHaveBeenCalledWith('org-1', 'cred-1');
  });

  it('accepts a matching x-organization-id header', async () => {
    const ctx = executionContext({ headers: { authorization: 'Bearer k', 'x-organization-id': 'org-1' } });
    expect(await guard(activeCredential()).canActivate(ctx)).toBe(true);
  });

  it.each([
    ['no Authorization header', {}],
    ['a non-Bearer scheme', { authorization: 'Basic abc' }],
    ['an empty Bearer token', { authorization: 'Bearer    ' }],
  ])('rejects %s', async (_label, headers) => {
    await expect(guard(activeCredential()).canActivate(executionContext({ headers }))).rejects.toMatchObject({
      name: 'UnauthorizedException',
      message: expect.stringMatching(/Missing API credential/),
    });
  });

  it.each([
    ['unknown', undefined],
    ['revoked', { status: 'REVOKED' }],
  ])('rejects an %s key', async (_label, credential) => {
    await expect(
      guard(credential).canActivate(executionContext({ headers: { authorization: 'Bearer k' } })),
    ).rejects.toThrow(/invalid or has been revoked/);
  });

  it('rejects an expired key, but accepts one expiring in the future', async () => {
    const ctx = () => executionContext({ headers: { authorization: 'Bearer k' } });
    await expect(
      guard(activeCredential({ expiresAt: new Date(Date.now() - 1000) })).canActivate(ctx()),
    ).rejects.toThrow(/expired/);
    expect(await guard(activeCredential({ expiresAt: new Date(Date.now() + 60_000) })).canActivate(ctx())).toBe(true);
  });

  it('refuses a key OctaP blocked with 403 API_KEY_BLOCKED, apart from a bad key', async () => {
    const ctx = () => executionContext({ headers: { authorization: 'Bearer k' } });
    const refused = (await guard(activeCredential({ blockedAt: new Date(), blockReasonCode: 'UNUSUAL_TRAFFIC' }))
      .canActivate(ctx())
      .catch((error: unknown) => error)) as { getStatus(): number; getResponse(): unknown };
    expect(refused.getStatus()).toBe(403);
    expect(refused.getResponse()).toMatchObject({ code: 'API_KEY_BLOCKED' });
    // The internal reason never reaches the caller.
    expect(JSON.stringify(refused.getResponse())).not.toContain('UNUSUAL_TRAFFIC');
    expect(await guard(activeCredential({ blockedAt: null })).canActivate(ctx())).toBe(true);
  });

  it('rejects a stolen key replayed with a different org header (anti cross-tenant spoofing)', async () => {
    const ctx = executionContext({
      headers: { authorization: 'Bearer octap_live_org1key', 'x-organization-id': 'org-2' },
    });
    await expect(guard(activeCredential()).canActivate(ctx)).rejects.toMatchObject({
      name: 'ForbiddenException',
      message: expect.stringMatching(/does not match this API credential/),
    });
  });
});

describe('ApiKeyGuard: @Public()', () => {
  it('lets a public route through without any credential, never touching the repository or Redis', async () => {
    const findByKeyHash = vi.fn();
    const g = new ApiKeyGuard(
      stub<ApiCredentialsRepository>({ findByKeyHash }),
      new Reflector(),
      stub<Redis>(),
      licenses(),
    );

    expect(await g.canActivate(executionContext({ handler: route(Public()) }))).toBe(true);
    expect(findByKeyHash).not.toHaveBeenCalled();
  });

  it('honours @Public() on the controller class', async () => {
    @Public()
    class CustomerController {}

    const ctx = executionContext({ klass: CustomerController });
    expect(await guard(undefined).canActivate(ctx)).toBe(true);
    expect(ctx.request.tenant).toBeUndefined();
  });

  it('marks exactly the customer-device routes public', () => {
    const isPublic = (target: object) => Reflect.getMetadata(IS_PUBLIC_KEY, target) === true;
    expect(isPublic(IdentityController)).toBe(true);
    expect(isPublic(CreditsController.prototype.finalizePosRedemption)).toBe(true);
    for (const merchantRoute of [
      'earn',
      'reservePosRedemption',
      'reverseTransaction',
      'getBalance',
      'getTransactions',
    ] as const) {
      expect(isPublic(CreditsController.prototype[merchantRoute]), merchantRoute).toBe(false);
    }
    expect(isPublic(CreditsController)).toBe(false);
  });
});

describe('ApiKeyGuard: scopes', () => {
  it('blocks a write attempt from a read-only credential (privilege escalation)', async () => {
    const writeRoute = route(Scopes('write'));
    expect(Reflect.getMetadata(SCOPES_KEY, writeRoute)).toEqual(['write']);

    const ctx = executionContext({ headers: { authorization: 'Bearer k' }, handler: writeRoute });
    await expect(guard(activeCredential({ scopes: ['read'] })).canActivate(ctx)).rejects.toThrow(
      /missing the required "write" scope/,
    );
  });

  it('honours class-level scopes when the handler declares none', async () => {
    @Scopes('admin')
    class AdminController {}

    const ctx = executionContext({ headers: { authorization: 'Bearer k' }, klass: AdminController });
    await expect(guard(activeCredential()).canActivate(ctx)).rejects.toThrow(/"admin" scope/);
  });

  it('passes when the credential holds every required scope', async () => {
    const ctx = executionContext({ headers: { authorization: 'Bearer k' }, handler: route(Scopes('read', 'write')) });
    expect(await guard(activeCredential()).canActivate(ctx)).toBe(true);
  });
});

describe('ApiKeyGuard: rate limiting', () => {
  it('rejects once the per-credential rate limit is exceeded', async () => {
    const g = guard(activeCredential());
    const ctx = () => executionContext({ headers: { authorization: 'Bearer octap_live_ratelimited' } });

    for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i++) {
      expect(await g.canActivate(ctx())).toBe(true);
    }
    await expect(g.canActivate(ctx())).rejects.toThrow(/Rate limit exceeded/);
  });

  it('fails closed (503) when Redis is unreachable for rate limiting', async () => {
    const brokenRedis = stub<Redis>({
      incr: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    await expect(
      guard(activeCredential(), brokenRedis).canActivate(executionContext({ headers: { authorization: 'Bearer k' } })),
    ).rejects.toMatchObject({
      name: 'ServiceUnavailableException',
      message: expect.stringMatching(/Rate limiting is temporarily unavailable/),
    });
  });
});

describe('ApiKeyGuard: lastUsedAt', () => {
  it('a failing lastUsedAt write is logged, never rejected, and the request still passes', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const touchLastUsed = vi.fn(async () => {
        throw new Error('connection terminated');
      });
      const ctx = executionContext({ headers: { authorization: 'Bearer k' } });

      expect(await guard(activeCredential(), fakeRedis(), touchLastUsed).canActivate(ctx)).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));

      expect(touchLastUsed).toHaveBeenCalledWith('org-1', 'cred-1');
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/lastUsedAt.*cred-1.*connection terminated/));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      error.mockRestore();
    }
  });
});

describe('ApiKeyGuard: the sandbox boundary (OCT-297)', () => {
  const sandbox = activeCredential({ environment: 'SANDBOX' });
  const writeCtx = (handler: () => void, method = 'POST') =>
    executionContext({ headers: { authorization: 'Bearer octap_test_k' }, method, handler });

  it('carries the key environment on the tenant', async () => {
    const ctx = executionContext({ headers: { authorization: 'Bearer octap_test_k' } });
    expect(await guard(sandbox).canActivate(ctx)).toBe(true);
    expect(ctx.request.tenant).toMatchObject({ environment: 'SANDBOX' });
  });

  it.each(['POST', 'PATCH', 'PUT', 'DELETE'])('refuses a sandbox key on an unmarked %s route', async (method) => {
    await expect(guard(sandbox).canActivate(writeCtx(route(Scopes('write')), method))).rejects.toMatchObject({
      name: 'ForbiddenException',
      response: expect.objectContaining({ code: SANDBOX_NOT_SUPPORTED }),
    });
  });

  it('lets a sandbox key read, and write where the route supports sandbox', async () => {
    expect(await guard(sandbox).canActivate(writeCtx(route(Scopes('read')), 'GET'))).toBe(true);
    expect(await guard(sandbox).canActivate(writeCtx(route(Scopes('write'), SandboxSupported())))).toBe(true);
  });

  it('leaves live keys alone on unmarked write routes', async () => {
    const live = activeCredential({ environment: 'LIVE' });
    expect(await guard(live).canActivate(writeCtx(route(Scopes('write'))))).toBe(true);
  });

  it('marks exactly earn, reserve and reverse as sandbox-supported among the credits writes', () => {
    const reflector = new Reflector();
    const marked = (name: keyof CreditsController) =>
      reflector.get<boolean>(SANDBOX_SUPPORTED_KEY, CreditsController.prototype[name] as unknown as () => void) ??
      false;
    expect(marked('earn')).toBe(true);
    expect(marked('reservePosRedemption')).toBe(true);
    // Role gaps (Hiếu 2026-12-21): a sandbox reversal, on the sandbox ledger.
    expect(marked('reverseTransaction')).toBe(true);
  });

  it('marks exactly voucher claim and use as sandbox-supported among the rewards writes', () => {
    const reflector = new Reflector();
    const marked = (name: keyof RewardsController) =>
      reflector.get<boolean>(SANDBOX_SUPPORTED_KEY, RewardsController.prototype[name] as unknown as () => void) ??
      false;
    expect(marked('claimVoucher')).toBe(true);
    expect(marked('prepareVoucherUse')).toBe(true);
    // No sandbox grant (Hiếu 2026-12-21), nor reissue or voucher authoring.
    for (const name of ['grantVoucher', 'reissueVoucher', 'createVoucher'] as const) expect(marked(name)).toBe(false);
  });
});
