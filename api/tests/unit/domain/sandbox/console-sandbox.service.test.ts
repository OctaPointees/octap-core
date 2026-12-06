import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleSandboxService } from '#domain/sandbox/console-sandbox.service.js';
import type { SandboxCreditsService } from '#domain/sandbox/sandbox-credits.service.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import type { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import type { SandboxRepository } from '#infra/db/repositories/sandbox.repository.js';
import { stub } from '../../../helpers/stub.js';

const ORG = 'org-1';
const MEMBER = 'member-1';
const OLD_KEY = '11111111-1111-4111-8111-111111111111';
const NEW_KEY = '22222222-2222-4222-8222-222222222222';

const key = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  status: 'ACTIVE',
  environment: 'SANDBOX',
  scopes: ['read', 'write'],
  createdAt: new Date('2026-12-01T00:00:00Z'),
  ...over,
});

function setup(
  keys: unknown[] = [key(OLD_KEY), key(NEW_KEY, { createdAt: new Date('2026-12-02T00:00:00Z') })],
  hold: Record<string, unknown> = { status: 'PENDING', digest: 'sandbox_abc' },
) {
  const credentials = vi.fn(async () => keys);
  const earn = vi.fn(async () => ({ isSandbox: true }));
  const reserve = vi.fn(async () => hold);
  const finalize = vi.fn(async () => ({ isSandbox: true, status: 'CONFIRMED' }));
  const withDeveloperAccess = vi.fn(async (_user: string, _org: string, work: (tx: unknown) => unknown) => work('tx'));
  const reset = vi.fn(async () => ({ balancesCleared: 1, transactionsCleared: 2 }));
  const service = new ConsoleSandboxService(
    stub<ConsoleOrganizationsRepository>({ credentials, withDeveloperAccess }),
    stub<SandboxCreditsService>({ earn, reserve, finalize }),
    stub<SandboxRepository>({ reset }),
  );
  return { service, credentials, earn, reserve, finalize, withDeveloperAccess, reset };
}

describe('ConsoleSandboxService (OCT-433)', () => {
  it('earns under the newest active sandbox write key, with a generated idempotency key', async () => {
    const { service, earn } = setup([
      key(OLD_KEY),
      key(NEW_KEY, { createdAt: new Date('2026-12-02T00:00:00Z') }),
      key('33333333-3333-4333-8333-333333333333', { environment: 'LIVE', createdAt: new Date('2026-12-03T00:00:00Z') }),
      key('44444444-4444-4444-8444-444444444444', { status: 'REVOKED', createdAt: new Date('2026-12-04T00:00:00Z') }),
      key('55555555-5555-4555-8555-555555555555', { scopes: 'write', createdAt: new Date('2026-12-05T00:00:00Z') }),
    ]);
    await service.earn('u1', ORG, MEMBER, { purchaseAmount: 1000 });
    expect(earn).toHaveBeenCalledWith(
      { organizationId: ORG, credentialId: NEW_KEY, scopes: ['read', 'write'], environment: 'SANDBOX' },
      {
        organizationEndUserId: MEMBER,
        purchaseAmount: 1000,
        idempotencyKey: expect.stringMatching(/^console-sandbox-/),
      },
    );
  });

  it('uses the key named, and passes a campaign and idempotency key through', async () => {
    const { service, earn } = setup();
    const campaignId = '66666666-6666-4666-8666-666666666666';
    await service.earn('u1', ORG, MEMBER, {
      purchaseAmount: 5,
      credentialId: OLD_KEY,
      campaignId,
      idempotencyKey: 'demo-1',
    });
    expect(earn).toHaveBeenCalledWith(expect.objectContaining({ credentialId: OLD_KEY }), {
      organizationEndUserId: MEMBER,
      purchaseAmount: 5,
      idempotencyKey: 'demo-1',
      campaignId,
    });
  });

  it.each([
    [null, 'Send a JSON object'],
    [[], 'Send a JSON object'],
    [{ purchaseAmount: 1, extra: 1 }, 'Unsupported fields: extra'],
    [{ purchaseAmount: 0 }, 'purchaseAmount must be'],
    [{ purchaseAmount: 1.5 }, 'purchaseAmount must be'],
    [{ purchaseAmount: '1' }, 'purchaseAmount must be'],
    [{ purchaseAmount: 1, campaignId: 'x' }, 'campaignId must be a UUID'],
    [{ purchaseAmount: 1, credentialId: 'x' }, 'credentialId must be a UUID'],
    [{ purchaseAmount: 1, idempotencyKey: ' ' }, 'idempotencyKey must be'],
    [{ purchaseAmount: 1, idempotencyKey: 7 }, 'idempotencyKey must be'],
    [{ purchaseAmount: 1, idempotencyKey: 'k'.repeat(256) }, 'idempotencyKey must be'],
  ])('refuses an earn of %j', async (input, message) => {
    const { service, earn } = setup();
    await expect(service.earn('u1', ORG, MEMBER, input as never)).rejects.toThrow(
      expect.objectContaining({ constructor: BadRequestException, message: expect.stringContaining(message) }),
    );
    expect(earn).not.toHaveBeenCalled();
  });

  it('says to create a sandbox key when there is no usable one, and names a wrong one', async () => {
    const none = setup([key(OLD_KEY, { scopes: ['read'] }), key(NEW_KEY, { scopes: null })]);
    await expect(none.service.earn('u1', ORG, MEMBER, { purchaseAmount: 1 })).rejects.toThrow(
      /no active sandbox write key/,
    );
    const wrong = setup();
    await expect(
      wrong.service.earn('u1', ORG, MEMBER, {
        purchaseAmount: 1,
        credentialId: '77777777-7777-4777-8777-777777777777',
      }),
    ).rejects.toThrow(/credentialId is not an active sandbox write key/);
  });

  it('turns a refused console access into a 403, and lets other errors through', async () => {
    const { service, credentials, withDeveloperAccess } = setup();
    credentials.mockRejectedValueOnce(new ConsoleAccessError('no'));
    await expect(service.earn('u1', ORG, MEMBER, { purchaseAmount: 1 })).rejects.toBeInstanceOf(ForbiddenException);
    withDeveloperAccess.mockRejectedValueOnce(new ConsoleAccessError('no'));
    await expect(service.reset('u1', ORG)).rejects.toBeInstanceOf(ForbiddenException);
    const boom = new Error('database down');
    credentials.mockRejectedValueOnce(boom);
    await expect(service.earn('u1', ORG, MEMBER, { purchaseAmount: 1 })).rejects.toBe(boom);
  });

  it('reserves and settles a redemption at once, with an order reference made up when none is given', async () => {
    const { service, reserve, finalize } = setup();
    await service.redeem('u1', ORG, MEMBER, { pointsAmount: 300, discountAmount: 25000, currency: 'VND' });
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ credentialId: NEW_KEY }), {
      organizationEndUserId: MEMBER,
      pointsAmount: 300,
      discountAmount: 25000,
      currency: 'VND',
      orderReference: expect.stringMatching(/^sandbox-/),
      idempotencyKey: expect.stringMatching(/^console-sandbox-/),
    });
    expect(finalize).toHaveBeenCalledWith({ digest: 'sandbox_abc', signature: 'sandbox' });

    await service.redeem('u1', ORG, MEMBER, {
      pointsAmount: 1,
      discountAmount: 1,
      currency: 'VND',
      orderReference: 'order-9',
    });
    expect(reserve).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ orderReference: 'order-9' }));
  });

  it.each([
    [{ pointsAmount: 1, discountAmount: '1', currency: 'VND' }, 'discountAmount must be a number'],
    [{ pointsAmount: 1, discountAmount: 1, currency: 704 }, 'currency must be'],
    [{ pointsAmount: 1, discountAmount: 1, currency: 'VND', orderReference: 9 }, 'orderReference must be text'],
    [{ pointsAmount: -1, discountAmount: 1, currency: 'VND' }, 'pointsAmount must be'],
  ])('refuses a redemption of %j', async (input, message) => {
    const { service, reserve } = setup();
    await expect(service.redeem('u1', ORG, MEMBER, input)).rejects.toThrow(message);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('answers 409 for a redemption already settled, and never settles it twice', async () => {
    for (const hold of [
      { status: 'CONFIRMED', digest: 'sandbox_abc' },
      { status: 'PENDING', digest: null },
    ]) {
      const { service, finalize } = setup(undefined, hold);
      await expect(
        service.redeem('u1', ORG, MEMBER, { pointsAmount: 1, discountAmount: 1, currency: 'VND' }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(finalize).not.toHaveBeenCalled();
    }
  });

  it('resets the sandbox under developer access', async () => {
    const { service, withDeveloperAccess, reset } = setup();
    await expect(service.reset('u1', ORG)).resolves.toEqual({
      isSandbox: true,
      balancesCleared: 1,
      transactionsCleared: 2,
    });
    expect(withDeveloperAccess).toHaveBeenCalledWith('u1', ORG, expect.any(Function));
    expect(reset).toHaveBeenCalledWith('tx', ORG);
  });
});
