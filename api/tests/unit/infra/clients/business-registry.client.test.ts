import { afterEach, describe, expect, it, vi } from 'vitest';
import { BusinessRegistryClient } from '#infra/clients/vietqr/business-registry.client.js';

const answer = (body: unknown, status = 200) =>
  vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

describe('BusinessRegistryClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads a registered business', async () => {
    const fetch = answer({
      code: '00',
      data: {
        id: '0100109106',
        name: ' TẬP ĐOÀN ',
        internationalName: null,
        address: 'Hà Nội',
        status: 'NNT đang hoạt động',
      },
    });
    vi.stubGlobal('fetch', fetch);
    await expect(new BusinessRegistryClient().lookup('0100109106')).resolves.toEqual({
      found: true,
      business: {
        taxId: '0100109106',
        name: 'TẬP ĐOÀN',
        internationalName: null,
        shortName: null,
        address: 'Hà Nội',
        status: 'NNT đang hoạt động',
      },
    });
    expect(fetch.mock.calls[0][0]).toBe('https://api.vietqr.io/v2/business/0100109106');
  });

  it('tells an unknown tax ID from a lookup that could not be made', async () => {
    vi.stubGlobal('fetch', answer({ code: '51', desc: 'Tax not found', data: null }));
    await expect(new BusinessRegistryClient().lookup('0000000001')).resolves.toEqual({ found: false });
    vi.stubGlobal('fetch', answer({ error: true }, 502));
    await expect(new BusinessRegistryClient().lookup('0000000001')).resolves.toBeNull();
    vi.stubGlobal('fetch', answer({ code: '00', data: null }));
    await expect(new BusinessRegistryClient().lookup('0000000001')).resolves.toBeNull();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
    await expect(new BusinessRegistryClient().lookup('0000000001')).resolves.toBeNull();
  });

  describe('its cache', () => {
    afterEach(() => vi.useRealTimers());
    const viettel = { code: '00', data: { id: '0100109106', name: 'TẬP ĐOÀN', status: 'NNT đang hoạt động' } };
    // A stand-in for Redis: get and set, with the expiry Redis would apply.
    const fakeRedis = () => {
      const store = new Map<string, { value: string; ttl: number }>();
      return {
        store,
        get: vi.fn(async (key: string) => store.get(key)?.value ?? null),
        set: vi.fn(async (key: string, value: string, _ex: 'EX', ttl: number) => void store.set(key, { value, ttl })),
      };
    };
    const client = (redis: ReturnType<typeof fakeRedis>) =>
      new BusinessRegistryClient(redis as unknown as ConstructorParameters<typeof BusinessRegistryClient>[0]);

    it('answers from the cache for a day, then asks the register again', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const redis = fakeRedis();
      const fetch = answer(viettel);
      vi.stubGlobal('fetch', fetch);
      await client(redis).lookup('0100109106');
      await client(redis).lookup('0100109106');
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(redis.store.get('business-register:0100109106')?.ttl).toBe(30 * 86_400);
      vi.setSystemTime(Date.now() + 25 * 3_600_000);
      await client(redis).lookup('0100109106');
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('falls back to a kept company when the register is down, but never to a kept miss', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const redis = fakeRedis();
      vi.stubGlobal('fetch', answer(viettel));
      await client(redis).lookup('0100109106');
      vi.stubGlobal('fetch', answer({ code: '51', data: null }));
      await client(redis).lookup('0000000001');
      expect(redis.store.get('business-register:0000000001')?.ttl).toBe(3_600);
      vi.setSystemTime(Date.now() + 2 * 86_400_000);
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
      await expect(client(redis).lookup('0100109106')).resolves.toMatchObject({
        found: true,
        business: { name: 'TẬP ĐOÀN' },
      });
      await expect(client(redis).lookup('0000000001')).resolves.toBeNull();
    });

    it('still asks the register when Redis fails', async () => {
      const fetch = answer(viettel);
      vi.stubGlobal('fetch', fetch);
      const broken = {
        get: vi.fn().mockRejectedValue(new Error('offline')),
        set: vi.fn().mockRejectedValue(new Error('offline')),
      };
      await expect(
        client(broken as unknown as ReturnType<typeof fakeRedis>).lookup('0100109106'),
      ).resolves.toMatchObject({ found: true });
    });
  });
});
