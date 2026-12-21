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
import type { ConsoleEmailCodeService } from '#domain/identity/console-email-code.service.js';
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
  /** Whether the person has an open email-code window. */
  emailCodeOpen?: boolean;
  identity?: unknown;
}

function setup(platformAdminOnly = false, mcpWithoutOrganization = false, options: Options = {}) {
  const identity = { authenticate: vi.fn(async () => options.identity ?? googleIdentity) };
  const sessions = { authenticate: vi.fn(async () => options.identity ?? googleIdentity) };
  const emailCodes = { isOpen: vi.fn(async () => options.emailCodeOpen ?? false) };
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
    emailCodes as unknown as ConsoleEmailCodeService,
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
  return { run, identity, sessions, mcp, confirmations, record, emailCodes };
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

  describe('a change that needs a code from the sign-in email', () => {
    const member = {
      user: { id: 'u', systemRole: 'NONE' },
      organizations: [{ organizationId: 'org-a', persona: 'BUSINESS_OWNER' }],
    };
    const reverse = {
      method: 'POST',
      path: '/v1/console/organizations/org-a/transactions/t-1/reverse',
      params: { organizationId: 'org-a' },
      body: { reason: 'Wrong amount' },
    };
    // No code in the console since 2026-12-22 (Khánh), though never through an AI app.
    const block = {
      ...reverse,
      method: 'PATCH',
      path: '/v1/console/organizations/org-a/members/m-1',
      body: { status: 'BLOCKED' },
    };

    it('is refused without an open window, with EMAIL_CODE_REQUIRED', async () => {
      const { run, emailCodes } = setup(false, false, { identity: member });
      const refused = await run({ ...reverse, headers: bearer('google') }).result.catch((error) => error);
      expect(refused.getStatus()).toBe(403);
      expect(refused.getResponse()).toMatchObject({ code: 'EMAIL_CODE_REQUIRED' });
      expect(refused.getResponse().message).toContain('Reversing a transaction needs a code');
      expect(emailCodes.isOpen).toHaveBeenCalledWith({ identity: member, sessionId: undefined }, 'org-a');
    });

    it('goes through with an open window, for the session it signed in with', async () => {
      const { run, emailCodes } = setup(false, false, { identity: member, emailCodeOpen: true });
      const cookie = 'octap_console_session=session-1';
      const { result, request } = run({ ...reverse, headers: { cookie, 'x-octap-console': '1' } });
      await expect(result).resolves.toBe(true);
      expect(request.consoleSessionId).toBe('session-1');
      expect(request.emailCodeVerified).toBe(true);
      expect(emailCodes.isOpen).toHaveBeenCalledWith({ identity: member, sessionId: 'session-1' }, 'org-a');
    });

    it('tells the route nothing was verified for a change that needs no code', async () => {
      const { run, emailCodes } = setup(false, false, { identity: member, emailCodeOpen: true });
      for (const body of [{ metadata: {} }, { status: 'BLOCKED' }]) {
        const { result, request } = run({ ...block, body, headers: bearer('google') });
        await expect(result).resolves.toBe(true);
        expect(request.emailCodeVerified).toBeUndefined();
      }
      expect(emailCodes.isOpen).not.toHaveBeenCalled();
    });

    it('leaves an Owner-only change to the route for a Business Developer, but asks the Owner for a code', async () => {
      const levels = {
        method: 'POST',
        path: '/v1/console/organizations/org-a/change-requests',
        params: { organizationId: 'org-a' },
        body: { requestType: 'PROGRAM_CAP_CHANGE', payload: { budgetCap: 1 }, reason: 'x' },
        headers: bearer('google'),
      };
      const developer = {
        ...member,
        organizations: [{ organizationId: 'org-a', persona: 'BUSINESS_DEVELOPER' }],
      };
      const asDeveloper = setup(false, false, { identity: developer });
      const { result, request } = asDeveloper.run(levels);
      await expect(result).resolves.toBe(true);
      expect(request.emailCodeVerified).toBeUndefined();
      expect(asDeveloper.emailCodes.isOpen).not.toHaveBeenCalled();

      const owner = { ...member, organizations: [{ organizationId: 'org-a', persona: 'BUSINESS_OWNER' }] };
      const asOwner = setup(false, false, { identity: owner });
      const refused = await asOwner.run(levels).result.catch((error) => error);
      expect(refused.getResponse()).toMatchObject({ code: 'EMAIL_CODE_REQUIRED' });
      // Inviting a Developer and creating an API key need no code in the console (Khánh, 2026-12-19;
      // a live key too since 2026-12-21).
      const invite = {
        ...levels,
        method: 'POST',
        path: '/v1/console/organizations/org-a/invitations',
        body: { email: 'new@example.com' },
      };
      await expect(asOwner.run(invite).result).resolves.toBe(true);
      const key = { ...invite, path: '/v1/console/organizations/org-a/api-credentials', body: { name: 'POS' } };
      // Leaving out `environment` makes a live key.
      for (const body of [
        { name: 'POS', environment: 'SANDBOX' },
        { name: 'POS' },
        { name: 'POS', environment: 'LIVE' },
      ])
        await expect(asOwner.run({ ...key, body }).result).resolves.toBe(true);
      // Blocking a member and adding a webhook, which both may do, ask neither for a code (2026-12-22).
      await expect(asDeveloper.run({ ...block, headers: bearer('google') }).result).resolves.toBe(true);
      const webhook = {
        ...invite,
        path: '/v1/console/organizations/org-a/webhooks/endpoints',
        body: { url: 'https://merchant.example/hooks' },
      };
      await expect(asDeveloper.run(webhook).result).resolves.toBe(true);
      expect(asDeveloper.emailCodes.isOpen).not.toHaveBeenCalled();
    });

    it('is left to the route for someone outside the business, and for other changes', async () => {
      const { run, emailCodes } = setup(false, false, { identity: member });
      await expect(
        run({
          ...reverse,
          path: '/v1/console/organizations/org-b/transactions/t-1/reverse',
          params: { organizationId: 'org-b' },
          headers: bearer('google'),
        }).result,
      ).resolves.toBe(true);
      await expect(run({ ...block, body: { metadata: {} }, headers: bearer('google') }).result).resolves.toBe(true);
      await expect(run({ method: 'GET', path: '/v1/console/me', headers: bearer('google') }).result).resolves.toBe(
        true,
      );
      expect(emailCodes.isOpen).not.toHaveBeenCalled();
    });

    it('is refused to an MCP token, which is sent to the console', async () => {
      const { run, emailCodes } = setup(false, false, { writable: true, token: writeToken });
      await expect(run({ ...reverse, headers: mcpHeaders() }).result).rejects.toThrow(
        'Reversing a transaction needs a code from your sign-in email',
      );
      // No code in the console, but still never through an AI app, and the refusal names no code.
      const refused = await run({ ...block, headers: mcpHeaders() }).result.catch((error) => error);
      expect(refused.message).toBe(
        "Blocking or unblocking a member can't be done through an AI app. Do it in the OctaP console.",
      );
      expect(emailCodes.isOpen).not.toHaveBeenCalled();
    });
  });
});
