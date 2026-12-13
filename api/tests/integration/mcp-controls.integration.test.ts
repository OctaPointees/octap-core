import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, like } from 'drizzle-orm';
import type { McpPeopleList, McpTeamConnection, McpToolCallSummary } from '@octap/contracts';
import { MCP_BLOCKED_MESSAGE, MCP_DISABLED_MESSAGE } from '#domain/mcp-auth/mcp-oauth.service.js';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedOrganization } from './support/db.js';

const REDIRECT = 'http://localhost:6274/oauth/callback';
const RESOURCE = 'http://localhost:4100/mcp';
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

describe('MCP controls for Owners (OCT-437)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgA: string;
  let owner: string;
  let developer: string;

  beforeAll(async () => {
    // A fake Google token is `<subject>` or `<subject>|<nonce>`.
    ctx = await createTestApp(undefined, {
      verify: async (token: string) => {
        const [subject, nonce] = token.split('|');
        return {
          subject,
          email: `${subject}@example.com`,
          fullName: subject,
          avatarUrl: null,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          ...(nonce ? { nonce } : {}),
        };
      },
    });
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    vi.stubEnv('MCP_OAUTH_ISSUER_URL', 'http://127.0.0.1:3000');
    vi.stubEnv('MCP_OAUTH_SIGNING_KEY', Buffer.alloc(32, 3).toString('base64'));
    vi.stubEnv('CONSOLE_GOOGLE_CLIENT_ID', 'google-client');
    await resetDb(ctx.db);
    orgA = (await seedOrganization(ctx.db, { name: 'A Coffee' })).id;
    const signIn = async (subject: string) =>
      (await ctx.http().post('/v1/console/auth/google').send({ idToken: subject }).expect(201)).body.user.id as string;
    owner = await signIn('owner');
    developer = await signIn('dev');
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgA, systemUserId: owner, role: 'OWNER' },
      { organizationId: orgA, systemUserId: developer, role: 'BUSINESS_DEVELOPER' },
    ]);
  });

  /** Runs the browser flow for `subject`; returns the token, or the refusal when sign-in fails. */
  async function connect(subject: string, clientName: string, { write = false, status = 200 } = {}) {
    const clientId = (
      await ctx
        .http()
        .post('/oauth/register')
        .send({ client_name: clientName, redirect_uris: [REDIRECT] })
        .expect(201)
    ).body.client_id as string;
    const page = await ctx
      .http()
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: CHALLENGE,
        code_challenge_method: 'S256',
        resource: RESOURCE,
        ...(write ? { scope: 'mcp mcp:write' } : {}),
      })
      .expect(200);
    const { requestId } = JSON.parse(
      /<script id="config" type="application\/json">(.*?)<\/script>/.exec(page.text)![1],
    );
    let step = await ctx
      .http()
      .post('/oauth/authorize/google')
      .send({ requestId, credential: `${subject}|${requestId}` })
      .expect(status);
    if (status !== 200) return step.body.message as string;
    // A host that asks to make changes goes on to the organization step, where the user ticks it.
    if (step.body.organizations)
      step = await ctx
        .http()
        .post('/oauth/authorize/organization')
        .send({ requestId, organizationId: step.body.organizations[0].organizationId, allowWrite: write })
        .expect(200);
    const code = new URL(step.body.redirectTo).searchParams.get('code')!;
    const tokens = await ctx
      .http()
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        code_verifier: VERIFIER,
        client_id: clientId,
        redirect_uri: REDIRECT,
      })
      .expect(200);
    return tokens.body.access_token as string;
  }

  const as = (bearer: string) => ({
    settings: () =>
      ctx.http().get(`/v1/console/organizations/${orgA}/mcp-settings`).set('Authorization', `Bearer ${bearer}`),
    update: (body: unknown) =>
      ctx
        .http()
        .put(`/v1/console/organizations/${orgA}/mcp-settings`)
        .set('Authorization', `Bearer ${bearer}`)
        .send(body as object),
    team: () =>
      ctx.http().get(`/v1/console/organizations/${orgA}/mcp/connections`).set('Authorization', `Bearer ${bearer}`),
    signOut: (id: string) =>
      ctx
        .http()
        .delete(`/v1/console/organizations/${orgA}/mcp/connections/${id}`)
        .set('Authorization', `Bearer ${bearer}`),
    people: () =>
      ctx.http().get(`/v1/console/organizations/${orgA}/mcp/people`).set('Authorization', `Bearer ${bearer}`),
    setPerson: (userId: string, body: unknown) =>
      ctx
        .http()
        .put(`/v1/console/organizations/${orgA}/mcp/people/${userId}`)
        .set('Authorization', `Bearer ${bearer}`)
        .send(body as object),
    summary: (query: Record<string, string> = {}) =>
      ctx
        .http()
        .get(`/v1/console/organizations/${orgA}/mcp-tool-calls/summary`)
        .query(query)
        .set('Authorization', `Bearer ${bearer}`),
  });
  const check = (token: string) => ctx.http().get('/v1/console/mcp/token').set('Authorization', `Bearer ${token}`);
  // A write MCP may make (with mcp:write and a confirmation): refused before either is looked at.
  const mcpWrite = (token: string) =>
    ctx
      .http()
      .delete(`/v1/console/organizations/${orgA}/api-credentials/${randomUUID()}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-OctaP-MCP-Tool', 'revoke_api_key')
      .set('X-OctaP-MCP-Call', randomUUID());

  it('starts with MCP on and writes allowed; a Developer reads, only the Owner changes', async () => {
    expect((await as('dev').settings().expect(200)).body).toEqual({
      enabled: true,
      writesEnabled: true,
      yourAccess: 'ALLOWED',
    });
    await as('dev').update({ enabled: false }).expect(403);
    await as('owner').update({}).expect(400);
    await as('owner').update({ enabled: 'no' }).expect(400);
    await as('owner').update({ enabled: true, extra: 1 }).expect(400);
    const token = await connect('owner', 'Claude Code', { write: true });
    // An MCP token never changes them, even with mcp:write.
    await as(token).update({ writesEnabled: false }).expect(403);
  });

  it('turning MCP off signs everyone out, refuses sign-in, and is in the audit log', async () => {
    const mine = await connect('owner', 'Claude Code');
    const theirs = await connect('dev', 'Cursor');
    const off = await as('owner').update({ enabled: false }).expect(200);
    expect(off.body).toEqual({ enabled: false, writesEnabled: true, yourAccess: 'ALLOWED', signedOut: 2 });
    for (const token of [mine, theirs]) await check(token).expect(401);
    expect(await connect('owner', 'Claude Code', { status: 403 })).toBe(MCP_DISABLED_MESSAGE);
    const [audit] = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(
        and(eq(schema.auditLog.organizationId, orgA), eq(schema.auditLog.action, 'organization.mcp_settings_updated')),
      );
    expect(audit.changes).toEqual({ enabled: { from: true, to: false } });
    await as('owner').update({ enabled: true }).expect(200);
    await check(await connect('owner', 'Claude Code')).expect(200);
  });

  it('read only takes mcp:write away from connections already out, and gives it back', async () => {
    const token = await connect('owner', 'Claude Code', { write: true });
    expect((await check(token).expect(200)).body.scopes).toEqual(['mcp', 'mcp:write']);
    await as('owner').update({ writesEnabled: false }).expect(200);
    expect((await check(token).expect(200)).body.scopes).toEqual(['mcp']);
    expect((await as('owner').team().expect(200)).body.items[0].canMakeChanges).toBe(false);
    expect((await mcpWrite(token).expect(403)).body.message).toContain(
      'An Owner made MCP read-only for this organization',
    );
    // A sign-in while writes are off stays read-only.
    const later = await connect('owner', 'Cursor', { write: true });
    await as('owner').update({ writesEnabled: true }).expect(200);
    expect((await check(token).expect(200)).body.scopes).toEqual(['mcp', 'mcp:write']);
    expect((await check(later).expect(200)).body.scopes).toEqual(['mcp']);
  });

  it('shows the Owner everyone’s connections, and lets them sign one out', async () => {
    const mine = await connect('owner', 'Claude Code');
    const theirs = await connect('dev', 'Cursor', { write: true });
    await as('dev').team().expect(403);
    // An MCP host never sees the other connections, even naming its tool call.
    await as(mine).team().set('X-OctaP-MCP-Tool', 'list_staff').set('X-OctaP-MCP-Call', randomUUID()).expect(403);
    const items = (await as('owner').team().expect(200)).body.items as McpTeamConnection[];
    expect(items.map((item) => [item.clientName, item.user.label, item.persona, item.canMakeChanges])).toEqual([
      ['Cursor', 'dev', 'BUSINESS_DEVELOPER', true],
      ['Claude Code', 'owner', 'BUSINESS_OWNER', false],
    ]);
    expect(JSON.stringify(items)).not.toContain(theirs);
    await as('dev').signOut(items[0].id).expect(403);
    await as('owner').signOut(items[0].id).expect(200, { signedOut: 1 });
    await as('owner').signOut(items[0].id).expect(404);
    await as('owner').signOut('nope').expect(404);
    await check(theirs).expect(401);
    await check(mine).expect(200);

    // Each sign-in and the sign-out are in the audit log (OCT-437): the tokens themselves live in Redis.
    const audit = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, orgA), like(schema.auditLog.action, 'mcp.signed_%')))
      .orderBy(schema.auditLog.sequence);
    expect(audit.map((row) => [row.action, row.actorId, row.changes])).toEqual([
      ['mcp.signed_in', owner, { client: 'Claude Code', canWrite: false }],
      ['mcp.signed_in', developer, { client: 'Cursor', canWrite: true }],
      // Done by the Owner, about the developer's connection.
      ['mcp.signed_out', owner, { client: 'Cursor', userId: developer, reason: 'OWNER' }],
    ]);
    expect(audit[2].targetId).toBe(items[0].id);
    expect(audit[1].targetId).toBe(items[0].id);
  });

  it('blocks one person from MCP without touching anyone else or their dashboard, and is in the audit log', async () => {
    const mine = await connect('owner', 'Claude Code');
    const theirs = await connect('dev', 'Cursor');
    const people = (await as('owner').people().expect(200)).body as McpPeopleList;
    expect(people.items.map((p) => [p.user.label, p.persona, p.access, p.connections])).toEqual([
      ['owner', 'BUSINESS_OWNER', 'ALLOWED', 1],
      ['dev', 'BUSINESS_DEVELOPER', 'ALLOWED', 1],
    ]);
    await as('dev').people().expect(403);
    await as('dev').setPerson(owner, { access: 'BLOCKED' }).expect(403);
    await as(mine).people().set('X-OctaP-MCP-Tool', 'list_staff').set('X-OctaP-MCP-Call', randomUUID()).expect(403);
    await as('owner').setPerson(owner, { access: 'BLOCKED' }).expect(400);
    await as('owner').setPerson(developer, { access: 'SOMETIMES' }).expect(400);
    await as('owner').setPerson(randomUUID(), { access: 'BLOCKED' }).expect(404);

    await as('owner').setPerson(developer, { access: 'BLOCKED' }).expect(200, { access: 'BLOCKED', signedOut: 1 });
    await check(theirs).expect(401);
    await check(mine).expect(200);
    expect(await connect('dev', 'Cursor', { status: 403 })).toBe(MCP_BLOCKED_MESSAGE);
    // The dashboard still works for them, and tells them why MCP doesn't.
    expect((await as('dev').settings().expect(200)).body.yourAccess).toBe('BLOCKED');
    const [audit] = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.organizationId, orgA),
          eq(schema.auditLog.action, 'organization.member_mcp_access_updated'),
        ),
      );
    expect(audit.changes).toEqual({ userId: developer, access: { from: 'ALLOWED', to: 'BLOCKED' } });
    // Setting the same access again changes nothing and records nothing.
    await as('owner').setPerson(developer, { access: 'BLOCKED' }).expect(200, { access: 'BLOCKED', signedOut: 0 });

    await as('owner').setPerson(developer, { access: 'READ_ONLY' }).expect(200, { access: 'READ_ONLY', signedOut: 0 });
    const readOnly = await connect('dev', 'Cursor', { write: true });
    expect((await check(readOnly).expect(200)).body.scopes).toEqual(['mcp']);
    expect((await mcpWrite(readOnly).expect(403)).body.message).toContain('An Owner made MCP read-only for you');
    // A host that never asked to make changes is told to sign in again and allow them.
    expect((await mcpWrite(await connect('owner', 'Cursor')).expect(403)).body.message).toContain('Sign in again');
    await as('owner').setPerson(developer, { access: 'ALLOWED' }).expect(200);
    expect((await check(readOnly).expect(200)).body.scopes).toEqual(['mcp']);
    expect((await check(await connect('dev', 'Cursor', { write: true })).expect(200)).body.scopes).toEqual([
      'mcp',
      'mcp:write',
    ]);
    const audits = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'organization.member_mcp_access_updated'));
    expect(audits).toHaveLength(3);
  });

  it('summarises tool calls by day, tool and person, and names the app on each call', async () => {
    const token = await connect('owner', 'Claude Code');
    await ctx
      .http()
      .get(`/v1/console/organizations/${orgA}/budget`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-OctaP-MCP-Tool', 'get_budget')
      .set('X-OctaP-MCP-Call', randomUUID());
    const base = { organizationId: orgA, clientId: 'mcpc_x', persona: 'BUSINESS_OWNER', httpStatus: 200 };
    await ctx.db.insert(schema.mcpToolCalls).values([
      {
        ...base,
        userId: owner,
        callId: randomUUID(),
        tool: 'get_member',
        outcome: 'SUCCESS',
        occurredAt: new Date('2026-11-01T10:00:00Z'),
      },
      {
        ...base,
        userId: owner,
        callId: randomUUID(),
        tool: 'get_member',
        outcome: 'ERROR',
        httpStatus: 404,
        occurredAt: new Date('2026-11-01T11:00:00Z'),
      },
      {
        ...base,
        userId: developer,
        callId: randomUUID(),
        tool: 'list_vouchers',
        outcome: 'DENIED',
        httpStatus: 403,
        occurredAt: new Date('2026-11-02T01:00:00Z'),
      },
      // Outside the range.
      {
        ...base,
        userId: owner,
        callId: randomUUID(),
        tool: 'get_member',
        outcome: 'SUCCESS',
        occurredAt: new Date('2026-10-01T00:00:00Z'),
      },
    ] as never);
    await as('dev').summary().expect(403);
    await as('owner').summary({ from: '2026-01-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }).expect(400);
    const summary = (
      await as('owner').summary({ from: '2026-11-01T00:00:00Z', to: '2026-11-03T00:00:00Z' }).expect(200)
    ).body as McpToolCallSummary;
    expect(summary.totals).toEqual({ total: 3, success: 1, denied: 1, error: 1 });
    expect(summary.days).toEqual([
      { day: '2026-11-01', total: 2, success: 1, denied: 0, error: 1 },
      { day: '2026-11-02', total: 1, success: 0, denied: 1, error: 0 },
    ]);
    expect(summary.tools.map((row) => [row.tool, row.total])).toEqual([
      ['get_member', 2],
      ['list_vouchers', 1],
    ]);
    expect(summary.users.map((row) => [row.label, row.total])).toEqual([
      ['owner', 2],
      ['dev', 1],
    ]);
    const page = await ctx
      .http()
      .get(`/v1/console/organizations/${orgA}/mcp-tool-calls`)
      .query({ tool: 'get_budget' })
      .set('Authorization', 'Bearer owner')
      .expect(200);
    expect(page.body.items[0]).toMatchObject({ tool: 'get_budget', clientName: 'Claude Code' });
  });
});
