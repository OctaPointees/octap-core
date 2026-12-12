import { describe, expect, it, vi } from 'vitest';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import {
  ConsoleAccessGuard,
  MCP_OUTSIDE_TOOL_CALL_KEY,
  MCP_PREPARE_KEY,
  MCP_READ_ACTION_KEY,
  MCP_WITHOUT_ORGANIZATION_KEY,
  MCP_WRITABLE_KEY,
  MCP_WRITE_TARGET_KEY,
  PLATFORM_ADMIN_ONLY_KEY,
  type ConsoleRequest,
} from '#api/rest/console-access.guard.js';
import type { ConsoleIdentityService } from '#domain/identity/console-identity.service.js';
import type { ConsoleSessionService } from '#domain/identity/console-session.service.js';
import type { McpConfirmationService } from '#domain/mcp-auth/mcp-confirmation.service.js';
import type { McpOAuthService } from '#domain/mcp-auth/mcp-oauth.service.js';
import { McpToolCallsService } from '#domain/mcp-auth/mcp-tool-calls.service.js';

const googleIdentity = { user: { id: 'u', systemRole: 'SYSTEM_ADMIN' }, organizations: [] };
const mcpIdentity = { user: { id: 'u', systemRole: 'SYSTEM_ADMIN' }, organizations: [{ organizationId: 'org-a' }] };
const mcpToken = { active: true, organizationId: 'org-a', persona: 'BUSINESS_OWNER', scopes: ['mcp'] };
const writeToken = { ...mcpToken, scopes: ['mcp', 'mcp:write'] };

const CALL = '6f1c2a5e-8f3b-4d2a-9c1e-2b7d4e5f6a7b';

interface Options {
  writable?: boolean;
  prepare?: boolean;
  readAction?: boolean;
  mcpOutsideToolCall?: boolean;
  token?: typeof mcpToken;
  readOnlyBecause?: 'ORGANIZATION' | 'PERSON' | null;
}

function setup(platformAdminOnly = false, mcpWithoutOrganization = false, options: Options = {}) {
  const identity = { authenticate: vi.fn(async () => googleIdentity) };
  const sessions = { authenticate: vi.fn(async () => googleIdentity) };
  const token = options.token ?? mcpToken;
  const mcp = {
    authenticate: vi.fn(async () => ({
      identity: mcpIdentity,
      token,
      readOnlyBecause: options.readOnlyBecause ?? null,
    })),
    clientNameOf: vi.fn(() => 'Claude'),
  };
  const confirmations = { consume: vi.fn(async () => ({ kind: 'apply', id: 'confirmation' })) };
  const metadata: Record<string, unknown> = {
    [PLATFORM_ADMIN_ONLY_KEY]: platformAdminOnly,
    [MCP_WITHOUT_ORGANIZATION_KEY]: mcpWithoutOrganization,
    [MCP_WRITABLE_KEY]: options.writable ?? false,
    [MCP_PREPARE_KEY]: options.prepare ?? false,
    [MCP_READ_ACTION_KEY]: options.readAction ?? false,
    [MCP_OUTSIDE_TOOL_CALL_KEY]: options.mcpOutsideToolCall ?? false,
    [MCP_WRITE_TARGET_KEY]: options.writable ? { type: 'voucher', resultId: 'id' } : undefined,
  };
  // The real header parsing, with the write faked.
  const toolCalls = new McpToolCallsService({ record: vi.fn() } as never, {} as never, {} as never);
  const record = vi.spyOn(toolCalls, 'record').mockResolvedValue(undefined);
  const reflector = { getAllAndOverride: vi.fn((key: string) => metadata[key]) };
  const guard = new ConsoleAccessGuard(
    identity as unknown as ConsoleIdentityService,
    sessions as unknown as ConsoleSessionService,
    mcp as unknown as McpOAuthService,
    confirmations as unknown as McpConfirmationService,
    toolCalls,
    reflector as unknown as Reflector,
  );
  const run = (request: Partial<ConsoleRequest>) => {
    const full = { headers: {}, ...request } as ConsoleRequest;
    const context = {
      switchToHttp: () => ({ getRequest: () => full }),
      getHandler: () => undefined,
      getClass: () => undefined,
    } as unknown as ExecutionContext;
    return { result: guard.canActivate(context), request: full };
  };
  return { run, identity, sessions, mcp, confirmations, record };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
/** An MCP token, as the MCP server sends it: with the tool call it serves (OCT-296). */
const mcpHeaders = (token = 'octap_mcp_token') => ({
  ...bearer(token),
  'x-octap-mcp-tool': 'get_member',
  'x-octap-mcp-call': CALL,
});

describe('ConsoleAccessGuard', () => {
  it('requires a bearer credential or a console session', async () => {
    await expect(setup().run({}).result).rejects.toThrow('Sign in to the console first');
  });

  it('signs in with the console session cookie, only with the console header (OCT-432)', async () => {
    const { run, identity, sessions } = setup();
    const cookie = 'theme=dark; octap_console_session=session-1';
    await expect(run({ headers: { cookie } }).result).rejects.toThrow('x-octap-console');
    expect(sessions.authenticate).not.toHaveBeenCalled();

    const { result, request } = run({ headers: { cookie, 'x-octap-console': '1' } });
    await expect(result).resolves.toBe(true);
    expect(sessions.authenticate).toHaveBeenCalledWith('session-1');
    expect(identity.authenticate).not.toHaveBeenCalled();
    expect(request.consoleIdentity).toBe(googleIdentity);
  });

  it('prefers a bearer credential over the session cookie', async () => {
    const { run, identity, sessions } = setup();
    const { result } = run({ headers: { ...bearer('google-id-token'), cookie: 'octap_console_session=s' } });
    await expect(result).resolves.toBe(true);
    expect(identity.authenticate).toHaveBeenCalledWith('google-id-token');
    expect(sessions.authenticate).not.toHaveBeenCalled();
  });

  it('verifies a Google ID token as before', async () => {
    const { run, identity, mcp } = setup();
    const { result, request } = run({ method: 'POST', headers: bearer('google-id-token') });
    await expect(result).resolves.toBe(true);
    expect(identity.authenticate).toHaveBeenCalledWith('google-id-token');
    expect(mcp.authenticate).not.toHaveBeenCalled();
    expect(request.mcpToken).toBeUndefined();
  });

  it('lets an MCP token read its own organization', async () => {
    const { run, identity } = setup();
    const { result, request } = run({
      method: 'GET',
      params: { organizationId: 'org-a' },
      headers: mcpHeaders(),
    });
    await expect(result).resolves.toBe(true);
    expect(identity.authenticate).not.toHaveBeenCalled();
    expect(request.consoleIdentity).toBe(mcpIdentity);
    expect(request.mcpToken).toBe(mcpToken);
  });

  it('says why a write is read-only: the organization, the person, or a host that never asked', async () => {
    const write = (readOnlyBecause: Options['readOnlyBecause']) =>
      setup(false, false, { writable: true, readOnlyBecause }).run({
        method: 'PATCH',
        params: { organizationId: 'org-a' },
        headers: mcpHeaders(),
      }).result;
    await expect(write('ORGANIZATION')).rejects.toThrow('An Owner made MCP read-only for this organization');
    await expect(write('PERSON')).rejects.toThrow('An Owner made MCP read-only for you');
    await expect(write(null)).rejects.toThrow('Sign in again from your MCP client and allow it to make changes');
  });

  it('keeps an MCP token off writes, inside its organization and out of platform routes', async () => {
    const token = mcpHeaders();
    // A route that doesn't opt in refuses every MCP write, even with mcp:write.
    await expect(setup().run({ method: 'POST', headers: token }).result).rejects.toThrow('cannot make this change');
    await expect(
      setup(false, false, { token: writeToken }).run({ method: 'PATCH', headers: token }).result,
    ).rejects.toThrow('cannot make this change');
    // A route that opts in still refuses a token without mcp:write.
    await expect(
      setup(false, false, { writable: true }).run({
        method: 'PATCH',
        params: { organizationId: 'org-a' },
        headers: token,
      }).result,
    ).rejects.toThrow('read-only');
    await expect(
      setup().run({ method: 'GET', params: { organizationId: 'org-b' }, headers: token }).result,
    ).rejects.toThrow('another organization');
    // Even for a System Admin: platform administration needs the Google sign-in.
    await expect(setup(true).run({ method: 'GET', headers: token }).result).rejects.toThrow('platform administration');
  });

  it('keeps an MCP token off routes without an organization unless the route opts in', async () => {
    const token = mcpHeaders();
    // e.g. `organization-requests`, which answers across all the user's organizations.
    await expect(setup().run({ method: 'GET', headers: token }).result).rejects.toThrow('its own organization');
    await expect(setup().run({ method: 'GET', params: {}, headers: token }).result).rejects.toThrow(
      'its own organization',
    );
    await expect(setup(false, true).run({ method: 'GET', headers: token }).result).resolves.toBe(true);
    // A Google ID token is unaffected.
    await expect(setup().run({ method: 'GET', headers: bearer('google-id-token') }).result).resolves.toBe(true);
  });

  it('lets a write token make a confirmed change on a route that opts in (OCT-314)', async () => {
    const headers = mcpHeaders();
    const params = { organizationId: 'org-a' };
    const writable = { writable: true, token: writeToken };

    // No confirmation: refused before anything is consumed.
    const unconfirmed = setup(false, false, writable);
    await expect(unconfirmed.run({ method: 'POST', params, headers }).result).rejects.toThrow('confirmed by the user');
    expect(unconfirmed.confirmations.consume).not.toHaveBeenCalled();

    // Another organization: refused before the confirmation is consumed.
    const other = setup(false, false, writable);
    await expect(
      other.run({
        method: 'POST',
        params: { organizationId: 'org-b' },
        headers: { ...headers, 'x-mcp-confirmation': 'c' },
      }).result,
    ).rejects.toThrow('another organization');
    expect(other.confirmations.consume).not.toHaveBeenCalled();

    const confirmed = setup(false, false, writable);
    const { result, request } = confirmed.run({
      method: 'POST',
      path: '/v1/console/organizations/org-a/vouchers',
      body: { code: 'A' },
      params,
      headers: { ...headers, 'x-mcp-confirmation': 'c' },
    });
    await expect(result).resolves.toBe(true);
    expect(confirmed.confirmations.consume).toHaveBeenCalledWith(
      writeToken,
      { method: 'POST', path: '/v1/console/organizations/org-a/vouchers', body: { code: 'A' } },
      'c',
    );
    expect(request.mcpConfirmation).toEqual({ kind: 'apply', id: 'confirmation' });
    // What it changes and the confirmation it used, for the tool-call trail.
    expect(request.mcpWrite).toEqual({ target: { type: 'voucher', resultId: 'id' }, confirmationId: 'c' });

    // Preparing a change needs mcp:write but no confirmation.
    const prepare = setup(false, false, { prepare: true, token: writeToken });
    await expect(prepare.run({ method: 'POST', params, headers }).result).resolves.toBe(true);
    expect(prepare.confirmations.consume).not.toHaveBeenCalled();
    await expect(
      setup(false, false, { prepare: true }).run({ method: 'POST', params, headers }).result,
    ).rejects.toThrow('read-only');
  });

  it('passes the tool call on to be recorded, and records a refusal before throwing it (OCT-296)', async () => {
    const allowed = setup();
    const { result, request } = allowed.run({
      method: 'GET',
      params: { organizationId: 'org-a' },
      headers: mcpHeaders(),
    });
    await expect(result).resolves.toBe(true);
    expect(request.mcpCall).toEqual({ tool: 'get_member', id: CALL });
    // The interceptor records an allowed request, once the route has answered.
    expect(allowed.record).not.toHaveBeenCalled();

    const refused = setup();
    await expect(
      refused.run({ method: 'GET', params: { organizationId: 'org-b' }, headers: mcpHeaders() }).result,
    ).rejects.toThrow('another organization');
    expect(refused.record).toHaveBeenCalledWith(
      mcpToken,
      { tool: 'get_member', id: CALL },
      403,
      undefined,
      expect.any(Number),
    );
  });

  it('refuses an MCP request that names no tool call, and records nothing', async () => {
    for (const headers of [
      bearer('octap_mcp_token'),
      { ...bearer('octap_mcp_token'), 'x-octap-mcp-tool': 'get_member' },
      { ...mcpHeaders(), 'x-octap-mcp-call': 'not-a-uuid' },
      { ...mcpHeaders(), 'x-octap-mcp-tool': 'Get Member; drop' },
    ]) {
      const { run, record } = setup();
      await expect(run({ method: 'GET', params: { organizationId: 'org-a' }, headers }).result).rejects.toThrow(
        'must name its tool call',
      );
      expect(record).not.toHaveBeenCalled();
    }
  });

  it('lets the MCP server check its token without a tool call', async () => {
    const { run, record } = setup(false, true, { mcpOutsideToolCall: true });
    const { result, request } = run({ method: 'GET', headers: bearer('octap_mcp_token') });
    await expect(result).resolves.toBe(true);
    expect(request.mcpCall).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
  });

  describe('a POST that changes nothing (McpReadAction)', () => {
    it('lets a read-only MCP connection make an export link, and nothing else', async () => {
      const params = { organizationId: 'org-a' };
      const headers = mcpHeaders();
      const link = setup(false, false, { readAction: true });
      await expect(link.run({ method: 'POST', params, headers }).result).resolves.toBe(true);
      expect(link.confirmations.consume).not.toHaveBeenCalled();
      const write = setup(false, false);
      await expect(write.run({ method: 'POST', params, headers }).result).rejects.toThrow(
        'MCP access cannot make this change',
      );
    });
  });
});
