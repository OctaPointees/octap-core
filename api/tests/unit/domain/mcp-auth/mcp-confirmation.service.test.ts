import { describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type { McpTokenIntrospection } from '@octap/contracts';
import { McpConfirmationService } from '#domain/mcp-auth/mcp-confirmation.service.js';

/** The Redis commands the service uses, over a Map. TTLs are not modelled: a taken change had 300 s left. */
function setup() {
  const store = new Map<string, string>();
  const sets = new Map<string, Map<string, number>>();
  const redis = {
    set: vi.fn(async (key: string, value: string, ...options: unknown[]) => {
      if (options.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    del: vi.fn(async (key: string) => Number(store.delete(key))),
    exists: vi.fn(async (...keys: string[]) => keys.filter((key) => store.has(key)).length),
    // The open changes of a binding: a sorted set by expiry, over a Map of Maps.
    zadd: vi.fn(async (key: string, score: number, member: string) => {
      sets.set(key, new Map(sets.get(key)).set(member, score));
      return 1;
    }),
    expire: vi.fn(async () => 1),
    zremrangebyscore: vi.fn(async (key: string, _min: string, max: string) => {
      for (const [member, score] of sets.get(key) ?? []) if (score <= Number(max)) sets.get(key)?.delete(member);
      return 0;
    }),
    zrange: vi.fn(async (key: string) => [...(sets.get(key)?.keys() ?? [])]),
    // TAKE_SCRIPT: delete the key only if it still holds the value checked.
    eval: vi.fn(async (_script: string, _keys: number, key: string, expected: string) => {
      if (store.get(key) !== expected) return -2;
      store.delete(key);
      return 300_000;
    }),
  };
  return { service: new McpConfirmationService(redis as unknown as Redis), store };
}

const ORG = '11111111-1111-4111-8111-111111111111';
const PATH = `/v1/console/organizations/${ORG}/vouchers`;
const token = (overrides: Partial<McpTokenIntrospection> = {}): McpTokenIntrospection => ({
  active: true,
  clientId: 'client-a',
  scopes: ['mcp', 'mcp:write'],
  userId: 'user-1',
  organizationId: ORG,
  persona: 'BUSINESS_OWNER',
  resource: 'http://localhost:4100/mcp',
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  ...overrides,
});
const change = { method: 'post', path: PATH, body: { code: 'A' }, summary: '  Create A  ' };

describe('McpConfirmationService (OCT-314)', () => {
  it('stores a change and reads it back for the same connection only', async () => {
    const { service, store } = setup();
    const prepared = await service.prepare(token(), ORG, change);
    expect(prepared).toMatchObject({ method: 'POST', path: PATH, body: { code: 'A' }, summary: 'Create A' });
    // Stored under a hash of the id, never the id itself.
    expect([...store.keys()].some((key) => key.includes(prepared.confirmationId))).toBe(false);

    expect(await service.get(token(), prepared.confirmationId)).toEqual(prepared);
    for (const other of [{ userId: 'user-2' }, { clientId: 'client-b' }, { organizationId: 'org-b' }])
      await expect(service.get(token(other), prepared.confirmationId)).rejects.toThrow('No pending change');
    await expect(service.get(token(), 'unknown')).rejects.toThrow('No pending change');
  });

  it('refuses a change that is not a write to a console route of this organization', async () => {
    const { service } = setup();
    const refused = [
      { ...change, method: 'GET' },
      { ...change, method: undefined },
      { ...change, path: '/v1/console/organizations/other/vouchers' },
      { ...change, path: `${PATH}/../../x` },
      { ...change, path: `${PATH}?x=1` },
      { ...change, path: 42 },
      { ...change, body: [] },
      { ...change, body: 'text' },
      { ...change, body: { big: 'x'.repeat(20_000) } },
      { ...change, summary: '   ' },
      { ...change, summary: 'x'.repeat(1001) },
    ];
    for (const input of refused) await expect(service.prepare(token(), ORG, input)).rejects.toThrow();
    await expect(service.prepare(token(), ORG, null)).rejects.toThrow('method must be');
    // No body is an empty one.
    expect((await service.prepare(token(), ORG, { ...change, body: undefined })).body).toEqual({});
  });

  it('applies a confirmation once, for exactly its request, and replays the stored answer', async () => {
    const { service } = setup();
    const write = { method: 'POST', path: PATH, body: { code: 'A' } };
    const { confirmationId } = await service.prepare(token(), ORG, change);

    expect(await service.consume(token(), write, confirmationId)).toMatchObject({ kind: 'apply', id: confirmationId });
    // Used, and no answer kept yet: a racing second request is refused.
    await expect(service.consume(token(), write, confirmationId)).rejects.toThrow('already made');

    await service.storeResult(token(), write, confirmationId, { id: 'voucher-1' });
    expect(await service.consume(token(), write, confirmationId)).toEqual({
      kind: 'replay',
      body: { id: 'voucher-1' },
    });
    // The answer is replayed only for the same connection and the same request.
    await expect(service.consume(token({ clientId: 'client-b' }), write, confirmationId)).rejects.toThrow(
      'already made',
    );
    await expect(service.consume(token(), { ...write, body: { code: 'B' } }, confirmationId)).rejects.toThrow(
      'already made',
    );
    await service.storeResult(token(), { ...write, body: undefined }, 'other', undefined);
    expect(await service.consume(token(), { ...write, body: {} }, 'other')).toEqual({ kind: 'replay', body: null });
  });

  it('refuses another connection or another request without using the confirmation up', async () => {
    const { service } = setup();
    const write = { method: 'POST', path: PATH, body: { code: 'A' } };

    const stolen = (await service.prepare(token(), ORG, change)).confirmationId;
    await expect(service.consume(token({ userId: 'user-2' }), write, stolen)).rejects.toThrow('another connection');
    // Still its owner's to confirm.
    expect(await service.consume(token(), write, stolen)).toMatchObject({ kind: 'apply' });

    for (const altered of [
      { ...write, method: 'PATCH' },
      { ...write, path: `${PATH}/x` },
      { ...write, body: { code: 'A', extra: 1 } },
    ]) {
      const id = (await service.prepare(token(), ORG, change)).confirmationId;
      await expect(service.consume(token(), altered, id)).rejects.toThrow('not the change that was confirmed');
      expect(await service.consume(token(), write, id)).toMatchObject({ kind: 'apply' });
    }
  });

  it('makes a change once when two requests race for it, and puts back a refused one (OCT-422)', async () => {
    const { service, store } = setup();
    const write = { method: 'POST', path: PATH, body: { code: 'A' } };
    const { confirmationId } = await service.prepare(token(), ORG, change);
    const [first, second] = await Promise.allSettled([
      service.consume(token(), write, confirmationId),
      service.consume(token(), write, confirmationId),
    ]);
    // Both read it, only one took it: the other gets the usual "already made".
    expect([first.status, second.status].sort()).toEqual(['fulfilled', 'rejected']);
    const taken = (first.status === 'fulfilled' ? first.value : (second as PromiseFulfilledResult<never>).value) as {
      kind: 'apply';
      taken: { raw: string; ttlMs: number };
    };

    // The write was refused: back to pending, still bound to its connection and request.
    await service.restore(confirmationId, taken.taken);
    await expect(service.consume(token({ userId: 'user-2' }), write, confirmationId)).rejects.toThrow(
      'another connection',
    );
    // Never over a change already pending: the stored record stays as it is.
    const pending = new Map(store);
    await service.restore(confirmationId, { ...taken.taken, raw: '{"forged":true}' });
    expect(store).toEqual(pending);
    expect(await service.consume(token(), write, confirmationId)).toMatchObject({ kind: 'apply' });
    // Nor once its time is up.
    await service.restore(confirmationId, { ...taken.taken, ttlMs: -2 });
    await expect(service.consume(token(), write, confirmationId)).rejects.toThrow('already made');
  });

  it('tells whether a user still has a change waiting, through one client in one organization (OCT-422)', async () => {
    const { service } = setup();
    const binding = { userId: 'user-1', organizationId: ORG, clientId: 'client-a' };
    const write = { method: 'POST', path: PATH, body: { code: 'A' } };
    expect(await service.hasPending(binding)).toBe(false);
    const { confirmationId } = await service.prepare(token(), ORG, change);
    expect(await service.hasPending(binding)).toBe(true);
    for (const other of [{ userId: 'user-2' }, { clientId: 'client-b' }, { organizationId: 'org-b' }])
      expect(await service.hasPending({ ...binding, ...other })).toBe(false);

    const outcome = await service.consume(token(), write, confirmationId);
    expect(await service.hasPending(binding)).toBe(false);
    // A refused write puts it back: waiting again.
    await service.restore(confirmationId, (outcome as { taken: { raw: string; ttlMs: number } }).taken);
    expect(await service.hasPending(binding)).toBe(true);
    await service.cancel(binding, confirmationId);
    expect(await service.hasPending(binding)).toBe(false);
  });
});
