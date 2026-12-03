import { afterEach, describe, expect, it, vi } from 'vitest';
import { TOKEN_CHECK_CACHE_MS, coreTokenVerifier } from '../src/http.js';

const CORE = 'http://core.test';

function introspection(expiresAt: number) {
  return {
    active: true,
    clientId: 'mcpc_client',
    scopes: ['mcp'],
    userId: 'user-1',
    organizationId: 'org-1',
    persona: 'BUSINESS_OWNER',
    resource: 'http://mcp.test/mcp',
    expiresAt,
  };
}

function mockCore(answers: Array<{ status: number; body?: unknown }>) {
  const fetch = vi.fn(async () => {
    const next = answers.shift() ?? { status: 500 };
    return new Response(next.body === undefined ? '' : JSON.stringify(next.body), { status: next.status });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe('the token check cache', () => {
  it('asks Core once per token within the window, then again after it', async () => {
    let clock = 1_000_000;
    const expiresAt = Math.floor(clock / 1000) + 3600;
    const fetch = mockCore([
      { status: 200, body: introspection(expiresAt) },
      { status: 200, body: introspection(expiresAt) },
    ]);
    const verifier = coreTokenVerifier(CORE, () => clock);
    expect((await verifier.verifyAccessToken('mcp_a')).extra).toMatchObject({ organizationId: 'org-1' });
    await verifier.verifyAccessToken('mcp_a');
    expect(fetch).toHaveBeenCalledTimes(1);
    clock += TOKEN_CHECK_CACHE_MS;
    await verifier.verifyAccessToken('mcp_a');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never trusts a token past its own expiry, and never remembers a refusal', async () => {
    let clock = 1_000_000;
    const fetch = mockCore([
      { status: 200, body: introspection(Math.floor(clock / 1000) + 5) },
      { status: 401 },
      { status: 401 },
    ]);
    const verifier = coreTokenVerifier(CORE, () => clock);
    await verifier.verifyAccessToken('mcp_b');
    clock += 5_000;
    await expect(verifier.verifyAccessToken('mcp_b')).rejects.toThrow(/invalid or expired/);
    await expect(verifier.verifyAccessToken('mcp_b')).rejects.toThrow(/invalid or expired/);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('keeps each token apart', async () => {
    const fetch = mockCore([
      { status: 200, body: introspection(Math.floor(Date.now() / 1000) + 3600) },
      { status: 200, body: { ...introspection(Math.floor(Date.now() / 1000) + 3600), organizationId: 'org-2' } },
    ]);
    const verifier = coreTokenVerifier(CORE);
    expect((await verifier.verifyAccessToken('mcp_c')).extra).toMatchObject({ organizationId: 'org-1' });
    expect((await verifier.verifyAccessToken('mcp_d')).extra).toMatchObject({ organizationId: 'org-2' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
