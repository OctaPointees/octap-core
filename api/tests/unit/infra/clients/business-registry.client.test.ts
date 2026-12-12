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
});
