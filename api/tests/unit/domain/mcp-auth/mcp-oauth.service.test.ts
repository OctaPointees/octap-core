import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type { ConsoleIdentity, McpPersonAccess } from '@octap/contracts';
import {
  MCP_BLOCKED_MESSAGE,
  MCP_DISABLED_MESSAGE,
  MCP_TOKEN_PREFIX,
  McpOAuthService,
  OAuthProtocolError,
  isAllowedRedirectUri,
} from '#domain/mcp-auth/mcp-oauth.service.js';
import type { GoogleIdentityClient } from '#infra/clients/google/google-identity.client.js';
import type { ConsoleUsersRepository } from '#infra/db/repositories/console-users.repository.js';
import type { LicensesRepository } from '#infra/db/repositories/licenses.repository.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import type { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';

type Organization = ConsoleIdentity['organizations'][number];

/**
 * The Redis commands the service uses, over Maps: strings, and the per-user sorted sets of OCT-305.
 * TTLs are not modelled; the integration tests run against a real Redis.
 */
function fakeRedis() {
  const store = new Map<string, string>();
  const sets = new Map<string, Map<string, number>>();
  const set = (key: string) => sets.get(key) ?? sets.set(key, new Map()).get(key)!;
  const redis = {
    set: vi.fn(async (key: string, value: string) => (store.set(key, value), 'OK')),
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    mget: vi.fn(async (keys: string[]) => keys.map((key) => store.get(key) ?? null)),
    getdel: vi.fn(async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    }),
    del: vi.fn(async (key: string) => (store.delete(key) || sets.delete(key) ? 1 : 0)),
    zadd: vi.fn(async (key: string, score: number, member: string) => (set(key).set(member, score), 1)),
    zrem: vi.fn(async (key: string, ...members: string[]) => members.filter((m) => set(key).delete(m)).length),
    zrange: vi.fn(async (key: string) => [...set(key).entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m)),
    zremrangebyscore: vi.fn(async (key: string, _min: string, max: string) => {
      const doomed = [...set(key).entries()].filter(([, score]) => score <= Number(max)).map(([m]) => m);
      doomed.forEach((m) => set(key).delete(m));
      return doomed.length;
    }),
    expire: vi.fn(async () => 1),
    /** Queues the calls and runs them in order on `exec`. */
    multi: () => {
      const queued: Array<() => Promise<unknown>> = [];
      const chain: Record<string, unknown> = {
        exec: async () => {
          const results: Array<[null, unknown]> = [];
          for (const run of queued) results.push([null, await run()]);
          return results;
        },
      };
      for (const name of ['set', 'zadd', 'expire'] as const)
        chain[name] = (...args: unknown[]) => {
          queued.push(() => (redis[name] as (...a: unknown[]) => Promise<unknown>)(...args));
          return chain;
        };
      return chain;
    },
  };
  return { redis, store, sets };
}

const org = (organizationId: string, persona: Organization['persona'] = 'BUSINESS_OWNER'): Organization => ({
  organizationId,
  name: `Org ${organizationId}`,
  slug: organizationId,
  persona,
  organizationType: null,
  representativeName: null,
  logoUrl: null,
  verificationStatus: 'VERIFIED',
  verificationRequired: false,
});

const REDIRECT = 'http://localhost:6274/oauth/callback';
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

function setup(organizations: Organization[] = [org('org-a')]) {
  const { redis, store } = fakeRedis();
  let memberships = organizations;
  // The Google token in these tests is the nonce it was minted with.
  const google = {
    verify: vi.fn(async (token: string) => ({
      subject: 'google-sub',
      email: 'owner@example.com',
      fullName: 'Owner',
      avatarUrl: null,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      nonce: token,
    })),
  };
  const user = {
    id: 'user-1',
    email: 'owner@example.com',
    fullName: 'Owner',
    avatarUrl: null,
    systemRole: 'SYSTEM_USER',
  };
  const licenses = { requireFeature: vi.fn(async () => {}) };
  const users = {
    resolveGoogleUser: vi.fn(async () => user),
    findById: vi.fn(async (id: string) => (id === user.id ? user : null)),
    memberships: vi.fn(async () => memberships),
  };
  // The Owner's MCP settings per organization (OCT-437); every organization starts with both on.
  const mcp = new Map<string, { enabled: boolean; writesEnabled: boolean }>();
  const settingsOf = (id: string) => mcp.get(id) ?? { enabled: true, writesEnabled: true };
  // Each person's own access there, on top (OCT-437); everyone starts ALLOWED.
  const people = new Map<string, McpPersonAccess>();
  // The audit rows about connections (OCT-437), as the repository would record them.
  const audits: Array<{ action: string; targetId?: string | null; changes?: unknown; actor?: unknown }> = [];
  let failAudit = false;
  const consoleOrganizations = {
    recordMcpAudit: vi.fn(async (_id: string, records: typeof audits) => {
      if (failAudit) throw new Error('database down');
      audits.push(...records);
    }),
    mcpAccess: vi.fn(async (id: string, userId?: string) => ({
      ...settingsOf(id),
      person: people.get(`${id}:${userId}`) ?? 'ALLOWED',
    })),
    withOwnerAccess: vi.fn(async (userId: string, id: string, action: () => Promise<unknown>) => {
      const owner = memberships.some((m) => m.organizationId === id && m.persona === 'BUSINESS_OWNER');
      if (userId !== user.id || !owner) throw new ConsoleAccessError();
      return action();
    }),
  };
  const service = new McpOAuthService(
    redis as unknown as Redis,
    google as unknown as GoogleIdentityClient,
    users as unknown as ConsoleUsersRepository,
    licenses as unknown as LicensesRepository,
    consoleOrganizations as unknown as ConsoleOrganizationsRepository,
  );
  const clientId = service.register({ client_name: 'Inspector', redirect_uris: [REDIRECT] }).client_id;
  const authorize = (overrides: Record<string, unknown> = {}) =>
    service.startAuthorization({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
      state: 'xyz',
      resource: 'http://localhost:4100/mcp',
      ...overrides,
    });
  const codeFrom = (redirectTo: string) => new URL(redirectTo).searchParams.get('code')!;
  const exchange = (code: string, overrides: Record<string, unknown> = {}) =>
    service.exchangeCode({
      grant_type: 'authorization_code',
      code,
      code_verifier: VERIFIER,
      client_id: clientId,
      redirect_uri: REDIRECT,
      ...overrides,
    });
  /** Runs the whole flow for a one-organization user and returns the access token. */
  const signIn = async (allowWrite = false) => {
    const { requestId } = await authorize(allowWrite ? { scope: 'mcp mcp:write' } : {});
    let step = await service.completeGoogleSignIn(requestId, requestId);
    // A host that asks to make changes goes on to the organization step, where the user ticks it.
    if ('organizations' in step)
      step = await service.chooseOrganization(requestId, step.organizations[0].organizationId, allowWrite);
    if (!('redirectTo' in step)) throw new Error('expected a redirect');
    return (await exchange(codeFrom(step.redirectTo))).access_token;
  };
  return {
    service,
    store,
    users,
    audits,
    failAudits: () => (failAudit = true),
    clientId,
    authorize,
    exchange,
    codeFrom,
    signIn,
    setMemberships: (next: Organization[]) => (memberships = next),
    setMcp: (id: string, next: Partial<{ enabled: boolean; writesEnabled: boolean }>) =>
      mcp.set(id, { ...settingsOf(id), ...next }),
    setPerson: (id: string, userId: string, access: McpPersonAccess) => people.set(`${id}:${userId}`, access),
  };
}

beforeEach(() => {
  vi.stubEnv('MCP_OAUTH_ISSUER_URL', 'https://api.octap.example/');
  vi.stubEnv('MCP_OAUTH_SIGNING_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('CONSOLE_GOOGLE_CLIENT_ID', 'google-client');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('McpOAuthService metadata and registration', () => {
  it('publishes RFC 8414 metadata under the configured issuer, PKCE S256 only', () => {
    const { service } = setup();
    expect(service.metadata()).toMatchObject({
      issuer: 'https://api.octap.example',
      authorization_endpoint: 'https://api.octap.example/oauth/authorize',
      token_endpoint: 'https://api.octap.example/oauth/token',
      registration_endpoint: 'https://api.octap.example/oauth/register',
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
  });

  it('answers 503 until both MCP settings are configured', () => {
    vi.stubEnv('MCP_OAUTH_SIGNING_KEY', '');
    const { redis } = fakeRedis();
    const service = new McpOAuthService(redis as unknown as Redis, {} as never, {} as never, {} as never, {} as never);
    expect(() => service.register({ redirect_uris: [REDIRECT] })).toThrow('MCP sign-in is not configured');
  });

  it('registers public clients only, with safe redirect URIs', () => {
    const { service } = setup();
    for (const body of [
      {},
      { redirect_uris: [] },
      { redirect_uris: ['http://evil.example/cb'] },
      { redirect_uris: ['javascript:alert(1)'] },
      { redirect_uris: ['https://host/cb#frag'] },
      { redirect_uris: Array.from({ length: 6 }, (_, i) => `https://host/${i}`) },
    ])
      expect(() => service.register(body)).toThrow(OAuthProtocolError);
    expect(() =>
      service.register({ redirect_uris: ['https://claude.ai/cb'], token_endpoint_auth_method: 'client_secret_basic' }),
    ).toThrow('Only public clients');
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(isAllowedRedirectUri('http://127.0.0.1:33418/callback')).toBe(true);
    expect(isAllowedRedirectUri('cursor://anysphere.cursor-retrieval/oauth/callback')).toBe(true);
  });

  it('refuses a client id that was tampered with or signed by another key', async () => {
    const { clientId, authorize } = setup();
    const [payload, signature] = clientId.slice('mcpc_'.length).split('.');
    const forged = Buffer.from(JSON.stringify({ n: 'x', r: ['https://evil.example/cb'] })).toString('base64url');
    await expect(
      authorize({ client_id: `mcpc_${forged}.${signature}`, redirect_uri: 'https://evil.example/cb' }),
    ).rejects.toThrow('Unknown client_id');
    vi.stubEnv('MCP_OAUTH_SIGNING_KEY', Buffer.alloc(32, 8).toString('base64'));
    await expect(authorize({ client_id: `mcpc_${payload}.${signature}` })).rejects.toThrow('Unknown client_id');
  });
});

describe('McpOAuthService authorization', () => {
  it('requires a registered redirect URI, code response type, PKCE S256 and the mcp scope', async () => {
    const { authorize } = setup();
    await expect(authorize({ redirect_uri: 'http://localhost:9/other' })).rejects.toThrow('Unknown client_id');
    await expect(authorize({ response_type: 'token' })).rejects.toThrow('response_type must be code');
    await expect(authorize({ code_challenge_method: 'plain' })).rejects.toThrow('PKCE is required');
    await expect(authorize({ code_challenge: undefined })).rejects.toThrow('PKCE is required');
    await expect(authorize({ scope: 'admin' })).rejects.toThrow('Only the mcp and mcp:write scopes');
    await expect(authorize({ resource: 'not a url' })).rejects.toThrow('resource is required');
    await expect(authorize({ resource: undefined })).rejects.toThrow('resource is required');
    const view = await authorize({ scope: 'mcp' });
    expect(view).toMatchObject({
      clientName: 'Inspector',
      redirectHost: 'localhost:6274',
      googleClientId: 'google-client',
    });
  });

  it('refuses a Google token minted for another request or for the console', async () => {
    const { service, authorize } = setup();
    const { requestId } = await authorize();
    await expect(service.completeGoogleSignIn(requestId, 'other-nonce')).rejects.toThrow('not made for this request');
    await expect(service.completeGoogleSignIn('unknown', 'unknown')).rejects.toThrow('This sign-in expired');
  });

  it('refuses a user with no Owner or Developer organization', async () => {
    const { service, authorize } = setup([]);
    const { requestId } = await authorize();
    await expect(service.completeGoogleSignIn(requestId, requestId)).rejects.toThrow('not an Owner or Developer');
  });

  it('issues a code for the only organization, redirecting with state and issuer', async () => {
    const { service, authorize } = setup();
    const { requestId } = await authorize();
    const step = await service.completeGoogleSignIn(requestId, requestId);
    expect('redirectTo' in step).toBe(true);
    const redirect = new URL((step as { redirectTo: string }).redirectTo);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT);
    expect(redirect.searchParams.get('state')).toBe('xyz');
    expect(redirect.searchParams.get('iss')).toBe('https://api.octap.example');
    // The pending request issues one code only.
    await expect(service.completeGoogleSignIn(requestId, requestId)).rejects.toThrow('This sign-in expired');
  });

  it('lets a user in several organizations pick one of their own', async () => {
    const { service, authorize, exchange, codeFrom } = setup([org('org-a'), org('org-b', 'BUSINESS_DEVELOPER')]);
    const { requestId } = await authorize();
    const step = await service.completeGoogleSignIn(requestId, requestId);
    expect(step).toEqual({
      organizations: [
        { organizationId: 'org-a', name: 'Org org-a', persona: 'BUSINESS_OWNER' },
        { organizationId: 'org-b', name: 'Org org-b', persona: 'BUSINESS_DEVELOPER' },
      ],
    });
    await expect(service.chooseOrganization(requestId, 'org-z')).rejects.toThrow('not an Owner or Developer');
    const chosen = await service.chooseOrganization(requestId, 'org-b');
    const token = (await exchange(codeFrom((chosen as { redirectTo: string }).redirectTo))).access_token;
    expect((await service.authenticate(token)).token).toMatchObject({
      organizationId: 'org-b',
      persona: 'BUSINESS_DEVELOPER',
    });
  });
});

describe('McpOAuthService token exchange', () => {
  it('exchanges a code once, and only with the matching client, redirect URI, verifier and resource', async () => {
    const { service, authorize, exchange, codeFrom, clientId } = setup();
    const issue = async () => {
      const { requestId } = await authorize();
      return codeFrom(
        ((await service.completeGoogleSignIn(requestId, requestId)) as { redirectTo: string }).redirectTo,
      );
    };
    for (const overrides of [
      { code_verifier: 'w'.repeat(64) },
      { redirect_uri: 'http://localhost:6274/other' },
      { client_id: `${clientId}x` },
      { resource: 'http://localhost:9999/mcp' },
    ])
      await expect(exchange(await issue(), overrides)).rejects.toMatchObject({
        response: { error: 'invalid_grant' },
      });
    await expect(exchange('code', { grant_type: 'refresh_token' })).rejects.toMatchObject({
      response: { error: 'unsupported_grant_type' },
    });
    const code = await issue();
    const tokens = await exchange(code, { resource: 'http://localhost:4100/mcp' });
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'mcp' });
    expect(tokens.access_token.startsWith(MCP_TOKEN_PREFIX)).toBe(true);
    await expect(exchange(code)).rejects.toMatchObject({ response: { error: 'invalid_grant' } });
  });

  it('stores only hashes of codes and tokens', async () => {
    const { signIn, store } = setup();
    const token = await signIn();
    expect([...store.keys()].some((key) => key.includes(token))).toBe(false);
    expect([...store.values()].some((value) => value.includes(token))).toBe(false);
  });
});

describe('McpOAuthService access tokens', () => {
  it('resolves a token to the bound organization only', async () => {
    const { service, signIn } = setup([org('org-a')]);
    const token = await signIn();
    const { identity, token: introspection } = await service.authenticate(token);
    expect(identity.user).toMatchObject({ id: 'user-1', email: 'owner@example.com' });
    expect(identity.organizations.map((o) => o.organizationId)).toEqual(['org-a']);
    expect(introspection).toMatchObject({
      active: true,
      userId: 'user-1',
      organizationId: 'org-a',
      persona: 'BUSINESS_OWNER',
      resource: 'http://localhost:4100/mcp',
      scopes: ['mcp'],
    });
  });

  it('refuses unknown, revoked and expired tokens', async () => {
    const { service, signIn } = setup();
    await expect(service.authenticate(`${MCP_TOKEN_PREFIX}unknown`)).rejects.toThrow('invalid or expired');
    const revoked = await signIn();
    await service.revoke({ token: revoked });
    await expect(service.authenticate(revoked)).rejects.toThrow('invalid or expired');
    const expired = await signIn();
    vi.useFakeTimers({ now: Date.now() + 3601 * 1000 });
    try {
      await expect(service.authenticate(expired)).rejects.toThrow('invalid or expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a token once its user loses the membership or the persona changes', async () => {
    const { service, signIn, setMemberships } = setup([org('org-a')]);
    const lost = await signIn();
    setMemberships([]);
    await expect(service.authenticate(lost)).rejects.toThrow('access to this organization changed');
    setMemberships([org('org-a')]);
    // Removed on first refusal, so restoring the membership does not revive it.
    await expect(service.authenticate(lost)).rejects.toThrow('invalid or expired');
    const demoted = await signIn();
    setMemberships([org('org-a', 'BUSINESS_DEVELOPER')]);
    await expect(service.authenticate(demoted)).rejects.toThrow('access to this organization changed');
  });
});

describe('McpOAuthService organization MCP settings (OCT-437)', () => {
  it('refuses sign-in to an organization whose Owner turned MCP off', async () => {
    const { service, authorize, setMcp } = setup();
    setMcp('org-a', { enabled: false });
    const { requestId } = await authorize();
    await expect(service.completeGoogleSignIn(requestId, requestId)).rejects.toThrow(MCP_DISABLED_MESSAGE);
  });

  it('refuses and ends a token once MCP is turned off', async () => {
    const { service, signIn, setMcp, store } = setup();
    const token = await signIn();
    setMcp('org-a', { enabled: false });
    await expect(service.authenticate(token)).rejects.toThrow(MCP_DISABLED_MESSAGE);
    expect([...store.keys()].some((key) => key.startsWith('mcp-oauth:token:'))).toBe(false);
    setMcp('org-a', { enabled: true });
    await expect(service.authenticate(token)).rejects.toThrow('invalid or expired');
  });

  it('takes mcp:write away from tokens already out while writes are off, and gives it back', async () => {
    const { service, signIn, setMcp } = setup();
    const token = await signIn(true);
    expect((await service.authenticate(token)).token.scopes).toEqual(['mcp', 'mcp:write']);
    setMcp('org-a', { writesEnabled: false });
    expect((await service.authenticate(token)).token.scopes).toEqual(['mcp']);
    expect((await service.listConnections('user-1')).items[0].canMakeChanges).toBe(false);
    setMcp('org-a', { writesEnabled: true });
    expect((await service.authenticate(token)).token.scopes).toEqual(['mcp', 'mcp:write']);
  });

  it('asks a host that wants to make changes on the organization step, even with one organization', async () => {
    const { service, authorize, codeFrom, exchange } = setup();
    const scopesAfter = async (allowWrite: unknown) => {
      const { requestId } = await authorize({ scope: 'mcp mcp:write' });
      const step = await service.completeGoogleSignIn(requestId, requestId);
      expect(step).toEqual({
        organizations: [{ organizationId: 'org-a', name: 'Org org-a', persona: 'BUSINESS_OWNER' }],
      });
      const chosen = (await service.chooseOrganization(requestId, 'org-a', allowWrite)) as { redirectTo: string };
      const { access_token } = await exchange(codeFrom(chosen.redirectTo));
      return (await service.authenticate(access_token)).token.scopes;
    };
    // Only a tick (true, not anything truthy) gives it changes.
    expect(await scopesAfter(true)).toEqual(['mcp', 'mcp:write']);
    expect(await scopesAfter(false)).toEqual(['mcp']);
    expect(await scopesAfter('true')).toEqual(['mcp']);
    expect(await scopesAfter(undefined)).toEqual(['mcp']);
  });

  it('issues read-only tokens while writes are off, even once they are back on', async () => {
    const { service, signIn, setMcp } = setup();
    setMcp('org-a', { writesEnabled: false });
    const token = await signIn(true);
    setMcp('org-a', { writesEnabled: true });
    expect((await service.authenticate(token)).token.scopes).toEqual(['mcp']);
  });

  it("leaves the dashboard assistant alone: it is Core's own", async () => {
    const { service, setMcp } = setup();
    setMcp('org-a', { enabled: false, writesEnabled: false });
    const token = await service.issueAssistantToken({
      userId: 'user-1',
      organizationId: 'org-a',
      persona: 'BUSINESS_OWNER',
      resource: 'http://localhost:4100/mcp',
    });
    expect((await service.authenticate(token)).token.scopes).toEqual(['mcp', 'mcp:write']);
    expect(service.clientNameOf('octap-dashboard-assistant')).toBe('Dashboard assistant');
  });
});

describe("McpOAuthService a person's own MCP access (OCT-437)", () => {
  it('refuses a blocked person at sign-in, saying an Owner blocked them', async () => {
    const { service, authorize, setPerson } = setup();
    setPerson('org-a', 'user-1', 'BLOCKED');
    const { requestId } = await authorize();
    await expect(service.completeGoogleSignIn(requestId, requestId)).rejects.toThrow(MCP_BLOCKED_MESSAGE);
  });

  it("ends a blocked person's token on its next use", async () => {
    const { service, signIn, setPerson } = setup();
    const token = await signIn();
    setPerson('org-a', 'user-1', 'BLOCKED');
    await expect(service.authenticate(token)).rejects.toThrow(MCP_BLOCKED_MESSAGE);
    expect((await service.listConnections('user-1')).items).toEqual([]);
  });

  it('says MCP is off, not that they are blocked, when it is off for everyone', async () => {
    const { service, authorize, setPerson, setMcp } = setup();
    setPerson('org-a', 'user-1', 'BLOCKED');
    setMcp('org-a', { enabled: false });
    const { requestId } = await authorize();
    await expect(service.completeGoogleSignIn(requestId, requestId)).rejects.toThrow(MCP_DISABLED_MESSAGE);
  });

  it('makes a read-only person read-only, at sign-in and on tokens already out', async () => {
    const { service, signIn, setPerson } = setup();
    const before = await signIn(true);
    setPerson('org-a', 'user-1', 'READ_ONLY');
    expect((await service.authenticate(before)).token.scopes).toEqual(['mcp']);
    const during = await signIn(true);
    setPerson('org-a', 'user-1', 'ALLOWED');
    expect((await service.authenticate(before)).token.scopes).toEqual(['mcp', 'mcp:write']);
    expect((await service.authenticate(during)).token.scopes).toEqual(['mcp']);
  });

  it("counts each person's connections, and signs out only the blocked person's in that organization", async () => {
    const { service, signIn } = setup();
    await signIn();
    await signIn();
    expect(await service.connectionCounts('org-a')).toEqual(new Map([['user-1', 2]]));
    expect(await service.signOutPerson('org-b', 'user-1')).toBe(0);
    expect(await service.signOutPerson('org-a', 'user-1')).toBe(2);
    expect(await service.connectionCounts('org-a')).toEqual(new Map());
  });
});

describe('McpOAuthService team connections (OCT-437)', () => {
  it('lists every connection in the organization for its Owner, with who signed in', async () => {
    const { service, signIn, clientId } = setup();
    await signIn(true);
    const { items } = await service.listOrganizationConnections('user-1', 'org-a');
    expect(items).toEqual([
      expect.objectContaining({
        clientName: 'Inspector',
        user: { id: 'user-1', label: 'Owner' },
        persona: 'BUSINESS_OWNER',
        canMakeChanges: true,
      }),
    ]);
    expect(service.clientNameOf(clientId)).toBe('Inspector');
  });

  it('is Owner only', async () => {
    const { service, signIn, setMemberships } = setup();
    await signIn();
    setMemberships([org('org-a', 'BUSINESS_DEVELOPER')]);
    await expect(service.listOrganizationConnections('user-1', 'org-a')).rejects.toThrow('Only the active Owner');
    await expect(service.listOrganizationConnections('someone-else', 'org-a')).rejects.toThrow('Only the active Owner');
  });

  it('signs out one connection, then all of them when MCP is turned off', async () => {
    const { service, signIn } = setup();
    const first = await signIn();
    const second = await signIn();
    const { items } = await service.listOrganizationConnections('user-1', 'org-a');
    expect(items).toHaveLength(2);
    await service.signOutOrganizationConnection('user-1', 'org-a', items[0].id);
    await expect(service.signOutOrganizationConnection('user-1', 'org-a', items[0].id)).rejects.toThrow(
      'No such MCP connection',
    );
    expect(await service.signOutOrganization('org-a')).toBe(1);
    for (const token of [first, second])
      await expect(service.authenticate(token)).rejects.toThrow('invalid or expired');
    expect((await service.listConnections('user-1')).items).toEqual([]);
  });
});

describe('audit rows for MCP connections (OCT-437)', () => {
  it('records each sign-in and each sign-out, with why, and the same connection id the lists show', async () => {
    const { service, signIn, audits, setMcp } = setup();
    await signIn(true);
    expect(audits).toEqual([
      {
        organizationId: 'org-a',
        action: 'mcp.signed_in',
        targetType: 'mcp_connection',
        targetId: expect.any(String),
        changes: { client: 'Inspector', canWrite: true },
        actor: { type: 'USER', id: 'user-1' },
      },
    ]);
    const [connection] = (await service.listConnections('user-1')).items;
    expect(audits[0].targetId).toBe(connection.id);
    await service.signOutConnection('user-1', connection.id);
    expect(audits[1]).toMatchObject({
      action: 'mcp.signed_out',
      targetId: connection.id,
      changes: { client: 'Inspector', userId: 'user-1', reason: 'SELF' },
      // No request here: the person.
      actor: { type: 'USER', id: 'user-1' },
    });

    await signIn();
    await signIn();
    const [one] = (await service.listOrganizationConnections('user-1', 'org-a')).items;
    await service.signOutOrganizationConnection('user-1', 'org-a', one.id);
    expect(audits.at(-1)).toMatchObject({ changes: { reason: 'OWNER' } });
    await service.signOutOrganization('org-a');
    expect(audits.at(-1)).toMatchObject({ changes: { reason: 'MCP_OFF' } });

    const token = await signIn();
    setMcp('org-a', { enabled: false });
    await expect(service.authenticate(token)).rejects.toThrow('turned off');
    expect(audits.at(-1)).toMatchObject({ changes: { reason: 'MCP_OFF' } });
    // An ended token leaves nothing more.
    const count = audits.length;
    await expect(service.authenticate(token)).rejects.toThrow('invalid or expired');
    expect(audits).toHaveLength(count);
  });

  it('says why: blocked, the access lost, or the AI app revoking it', async () => {
    const { service, signIn, audits, setPerson, setMemberships } = setup();
    let token = await signIn();
    setPerson('org-a', 'user-1', 'BLOCKED');
    await expect(service.authenticate(token)).rejects.toThrow('blocked');
    expect(audits.at(-1)).toMatchObject({ changes: { reason: 'BLOCKED' } });
    setPerson('org-a', 'user-1', 'ALLOWED');
    await signIn();
    expect(await service.signOutPerson('org-a', 'user-1')).toBe(1);
    expect(audits.at(-1)).toMatchObject({ changes: { reason: 'BLOCKED' } });

    token = await signIn();
    await service.revoke({ token });
    expect(audits.at(-1)).toMatchObject({ changes: { reason: 'HOST' } });

    token = await signIn();
    setMemberships([]);
    await expect(service.authenticate(token)).rejects.toThrow('changed');
    expect(audits.at(-1)).toMatchObject({ changes: { reason: 'ACCESS_LOST' } });
  });

  it('gives no token when the sign-in cannot be recorded, and still revokes when the sign-out cannot', async () => {
    const { service, signIn, failAudits, store } = setup();
    const token = await signIn();
    failAudits();
    await expect(signIn()).rejects.toThrow('database down');
    await expect(service.revoke({ token })).resolves.toEqual({});
    await expect(service.authenticate(token)).rejects.toThrow('invalid or expired');
    expect([...store.keys()].filter((key) => key.includes(':token:'))).toEqual([]);
  });

  it("never records the dashboard assistant's tokens", async () => {
    const { service, audits } = setup();
    const token = await service.issueAssistantToken({
      userId: 'user-1',
      organizationId: 'org-a',
      persona: 'BUSINESS_OWNER',
      resource: 'http://localhost:4100/mcp',
    });
    await service.revoke({ token });
    expect(audits).toEqual([]);
  });
});
