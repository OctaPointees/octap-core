import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleSandboxService } from '#domain/sandbox/console-sandbox.service.js';
import type { SandboxCreditsService } from '#domain/sandbox/sandbox-credits.service.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import type { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import type { SandboxRepository } from '#infra/db/repositories/sandbox.repository.js';
import { stub } from '../../../helpers/stub.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const OLD_KEY = '33333333-3333-4333-8333-333333333331';
const NEW_KEY = '33333333-3333-4333-8333-333333333332';
const CAMPAIGN = '44444444-4444-4444-8444-444444444444';

interface Key {
  id: string;
  status: string;
  environment: string;
  scopes: unknown;
  createdAt: Date;
}

const key = (id: string, overrides: Partial<Key> = {}): Key => ({
  id,
  status: 'ACTIVE',
  environment: 'SANDBOX',
  scopes: ['read', 'write'],
  createdAt: new Date('2026-12-01T00:00:00Z'),
  ...overrides,
});

function setup(
  keys: Key[] | Error = [key(OLD_KEY), key(NEW_KEY, { createdAt: new Date('2026-12-05T00:00:00Z') })],
  hold: { status: string; digest?: string } = { status: 'PENDING', digest: 'digest-1' },
) {
  const credentials = vi.fn(async () => {
    if (keys instanceof Error) throw keys;
    return keys;
  });
  const withDeveloperAccess = vi.fn(async (_user: string, _org: string, run: (tx: unknown) => Promise<unknown>) =>
    run('tx'),
  );
  const earn = vi.fn(async () => ({ transactionId: 'e1' }));
  const reserve = vi.fn(async () => ({ transactionId: 'r1', ...hold }));
  const finalize = vi.fn(async () => ({ transactionId: 'r1', status: 'CONFIRMED' }));
  const reset = vi.fn(async () => ({ transactions: 3, balances: 1 }));
  const service = new ConsoleSandboxService(
    stub<ConsoleOrganizationsRepository>({ credentials, withDeveloperAccess }),
    stub<SandboxCreditsService>({ earn, reserve, finalize }),
    stub<SandboxRepository>({ reset }),
  );
  return { service, earn, reserve, finalize, reset };
}

const REDEEM = { pointsAmount: 100, discountAmount: 10_000, currency: 'VND' };

describe('ConsoleSandboxService (OCT-433)', () => {
  it('earns under the newest active sandbox write key, with a generated idempotency key', async () => {
    const { service, earn } = setup();
    await service.earn('u1', ORG, MEMBER, { purchaseAmount: 100_000, campaignId: CAMPAIGN });
    expect(earn).toHaveBeenCalledWith(
      { organizationId: ORG, credentialId: NEW_KEY, scopes: ['read', 'write'], environment: 'SANDBOX' },
      expect.objectContaining({
        organizationEndUserId: MEMBER,
        purchaseAmount: 100_000,
        campaignId: CAMPAIGN,
        idempotencyKey: expect.stringMatching(/^console-sandbox-/),
      }),
    );
  });

  it('uses the key named, and refuses one that is not an active sandbox write key', async () => {
    const { service, earn } = setup([
      key(OLD_KEY),
      key(NEW_KEY, { scopes: ['read'] }),
      key('33333333-3333-4333-8333-333333333333', { environment: 'LIVE' }),
      key('33333333-3333-4333-8333-333333333334', { status: 'REVOKED' }),
      key('33333333-3333-4333-8333-333333333335', { scopes: 'write' }),
    ]);
    await service.earn('u1', ORG, MEMBER, { purchaseAmount: 1, credentialId: OLD_KEY, idempotencyKey: 'k1' });
    expect(earn).toHaveBeenCalledWith(
      expect.objectContaining({ credentialId: OLD_KEY }),
      expect.objectContaining({ idempotencyKey: 'k1' }),
    );
    await expect(service.earn('u1', ORG, MEMBER, { purchaseAmount: 1, credentialId: NEW_KEY })).rejects.toThrow(
      'credentialId is not an active sandbox write key of this organization',
    );
  });

  it('asks for a sandbox write key when the organization has none', async () => {
    const { service } = setup([key(OLD_KEY, { environment: 'LIVE' })]);
    const refused = service.earn('u1', ORG, MEMBER, { purchaseAmount: 1 });
    await expect(refused).rejects.toBeInstanceOf(ConflictException);
    await expect(refused).rejects.toThrow('There is no active sandbox write key');
  });

  it('refuses a malformed earn before reading any key', async () => {
    const { service, earn } = setup();
    for (const [input, message] of [
      [null, 'Send a JSON object'],
      [[], 'Send a JSON object'],
      [{ purchaseAmount: 1, extra: true }, 'Unsupported fields: extra'],
      [{ purchaseAmount: 0 }, 'purchaseAmount must be a whole number greater than zero'],
      [{ purchaseAmount: 1.5 }, 'purchaseAmount must be a whole number greater than zero'],
      [{ purchaseAmount: '10' }, 'purchaseAmount must be a whole number greater than zero'],
      [{ purchaseAmount: 1, campaignId: 'nope' }, 'campaignId must be a UUID'],
      [{ purchaseAmount: 1, credentialId: 7 }, 'credentialId must be a UUID'],
      [{ purchaseAmount: 1, idempotencyKey: '  ' }, 'idempotencyKey must be 1-255 characters'],
      [{ purchaseAmount: 1, idempotencyKey: 'k'.repeat(256) }, 'idempotencyKey must be 1-255 characters'],
      [{ purchaseAmount: 1, idempotencyKey: 5 }, 'idempotencyKey must be 1-255 characters'],
    ] as const) {
      const refused = service.earn('u1', ORG, MEMBER, input as never);
      await expect(refused).rejects.toBeInstanceOf(BadRequestException);
      await expect(refused).rejects.toThrow(message);
    }
    expect(earn).not.toHaveBeenCalled();
  });

  it('reserves and settles a redemption at once', async () => {
    const { service, reserve, finalize } = setup();
    expect(await service.redeem('u1', ORG, MEMBER, { ...REDEEM, orderReference: 'order-9' })).toEqual({
      transactionId: 'r1',
      status: 'CONFIRMED',
    });
    expect(reserve).toHaveBeenCalledWith(
      expect.objectContaining({ credentialId: NEW_KEY }),
      expect.objectContaining({ pointsAmount: 100, orderReference: 'order-9' }),
    );
    expect(finalize).toHaveBeenCalledWith({ digest: 'digest-1', signature: 'sandbox' });

    await service.redeem('u1', ORG, MEMBER, REDEEM);
    expect(reserve).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ orderReference: expect.stringMatching(/^sandbox-/) }),
    );
  });

  it('refuses a malformed redemption, and one already past its hold', async () => {
    const { service } = setup();
    for (const [input, message] of [
      [{ ...REDEEM, pointsAmount: -1 }, 'pointsAmount must be a whole number greater than zero'],
      [{ ...REDEEM, discountAmount: '10' }, 'discountAmount must be a number'],
      [{ ...REDEEM, currency: 704 }, 'currency must be an ISO 4217 code'],
      [{ ...REDEEM, orderReference: 9 }, 'orderReference must be text'],
      [{ ...REDEEM, tip: 1 }, 'Unsupported fields: tip'],
    ] as const) {
      await expect(service.redeem('u1', ORG, MEMBER, input as never)).rejects.toThrow(message);
    }
    for (const hold of [{ status: 'CONFIRMED', digest: 'd' }, { status: 'PENDING' }]) {
      const { service: done, finalize } = setup(undefined, hold);
      await expect(done.redeem('u1', ORG, MEMBER, REDEEM)).rejects.toThrow(
        `This redemption is already ${hold.status}: retry with a new idempotencyKey to redeem again`,
      );
      expect(finalize).not.toHaveBeenCalled();
    }
  });

  it('turns a missing Owner or Business Developer role into 403 and keeps other failures', async () => {
    await expect(
      setup(new ConsoleAccessError()).service.earn('u1', ORG, MEMBER, { purchaseAmount: 1 }),
    ).rejects.toThrow(ForbiddenException);
    await expect(setup(new Error('db down')).service.earn('u1', ORG, MEMBER, { purchaseAmount: 1 })).rejects.toThrow(
      'db down',
    );
  });

  it('resets the sandbox ledger as a Developer-level action', async () => {
    const { service, reset } = setup();
    expect(await service.reset('u1', ORG)).toEqual({ isSandbox: true, transactions: 3, balances: 1 });
    expect(reset).toHaveBeenCalledWith('tx', ORG);
  });
});
