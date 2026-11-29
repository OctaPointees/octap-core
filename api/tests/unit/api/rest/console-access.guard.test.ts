import { describe, expect, it, vi } from 'vitest';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import {
  ConsoleAccessGuard,
  MCP_OUTSIDE_TOOL_CALL_KEY,
  MCP_WITHOUT_ORGANIZATION_KEY,
  PLATFORM_ADMIN_ONLY_KEY,
  type ConsoleRequest,
} from '#api/rest/console-access.guard.js';
import type { ConsoleIdentityService } from '#domain/identity/console-identity.service.js';
import type { McpOAuthService } from '#domain/mcp-auth/mcp-oauth.service.js';
import { McpToolCallsService } from '#domain/mcp-auth/mcp-tool-calls.service.js';

const googleIdentity = { user: { id: 'u', systemRole: 'SYSTEM_ADMIN' }, organizations: [] };
const mcpIdentity = { user: { id: 'u', systemRole: 'SYSTEM_ADMIN' }, organizations: [{ organizationId: 'org-a' }] };
const mcpToken = { active: true, organizationId: 'org-a', persona: 'BUSINESS_OWNER' };

const CALL = '6f1c2a5e-8f3b-4d2a-9c1e-2b7d4e5f6a7b';

function setup(platformAdminOnly = false, mcpWithoutOrganization = false, mcpOutsideToolCall = false) {
  const identity = { authenticate: vi.fn(async () => googleIdentity) };
  const mcp = { authenticate: vi.fn(async () => ({ identity: mcpIdentity, token: mcpToken })) };
  const metadata: Record<string, boolean> = {
    [PLATFORM_ADMIN_ONLY_KEY]: platformAdminOnly,
    [MCP_WITHOUT_ORGANIZATION_KEY]: mcpWithoutOrganization,
    [MCP_OUTSIDE_TOOL_CALL_KEY]: mcpOutsideToolCall,
  };
  // The real header parsing, with the write faked.
  const toolCalls = new McpToolCallsService({ record: vi.fn() } as never, {} as never);
  const record = vi.spyOn(toolCalls, 'record').mockResolvedValue(undefined);
  const reflector = { getAllAndOverride: vi.fn((key: string) => metadata[key]) };
  const guard = new ConsoleAccessGuard(
    identity as unknown as ConsoleIdentityService,
    mcp as unknown as McpOAuthService,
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
  return { run, identity, mcp, record };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
/** An MCP token, as the MCP server sends it: with the tool call it serves (OCT-296). */
const mcpHeaders = (token = 'octap_mcp_token') => ({
  ...bearer(token),
  'x-octap-mcp-tool': 'get_member',
  'x-octap-mcp-call': CALL,
});

describe('ConsoleAccessGuard', () => {
  it('requires a bearer credential', async () => {
    await expect(setup().run({}).result).rejects.toThrow('Google ID token is required');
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

  it('keeps an MCP token read-only, inside its organization and out of platform routes', async () => {
    const token = mcpHeaders();
    await expect(setup().run({ method: 'POST', headers: token }).result).rejects.toThrow('read-only');
    await expect(setup().run({ method: 'PATCH', headers: token }).result).rejects.toThrow('read-only');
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
    expect(refused.record).toHaveBeenCalledWith(mcpToken, { tool: 'get_member', id: CALL }, 403);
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
    const { run, record } = setup(false, true, true);
    const { result, request } = run({ method: 'GET', headers: bearer('octap_mcp_token') });
    await expect(result).resolves.toBe(true);
    expect(request.mcpCall).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
  });
});
