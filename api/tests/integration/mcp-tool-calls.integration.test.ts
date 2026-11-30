import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { McpToolCallEntry } from '@octap/contracts';
import { McpOAuthService } from '#domain/mcp-auth/mcp-oauth.service.js';
import { McpToolCallRetentionWorker } from '#domain/mcp-auth/mcp-tool-call-retention.worker.js';
import { McpToolCallsRepository } from '#infra/db/repositories/mcp-tool-calls.repository.js';
import { withTenant } from '#infra/db/rls.js';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedMember, seedOrganization } from './support/db.js';

const RESOURCE = 'https://mcp.octap.test/mcp';

describe('MCP tool call trail (OCT-296)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgA: string;
  let orgB: string;
  let memberA: string;
  let owner: string;
  let developer: string;
  let ownerToken: string;
  let developerToken: string;

  beforeAll(async () => {
    ctx = await createTestApp(undefined, {
      verify: async (token: string) => ({
        subject: token,
        email: `${token}@example.com`,
        fullName: token,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      }),
    });
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    vi.stubEnv('MCP_OAUTH_ISSUER_URL', 'http://127.0.0.1:3000');
    vi.stubEnv('MCP_OAUTH_SIGNING_KEY', Buffer.alloc(32, 3).toString('base64'));
    await resetDb(ctx.db);
    orgA = (await seedOrganization(ctx.db, { name: 'A Coffee' })).id;
    orgB = (await seedOrganization(ctx.db, { name: 'B Bakery' })).id;
    const signIn = async (subject: string) =>
      (await ctx.http().post('/v1/console/auth/google').send({ idToken: subject }).expect(201)).body.user.id as string;
    owner = await signIn('owner');
    developer = await signIn('developer');
    const ownerB = await signIn('owner-b');
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgA, systemUserId: owner, role: 'OWNER' },
      { organizationId: orgA, systemUserId: developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgB, systemUserId: ownerB, role: 'OWNER' },
    ]);
    memberA = (await seedMember(ctx.db, orgA)).memberId;
    const oauth = ctx.app.get(McpOAuthService);
    ownerToken = await oauth.issueAssistantToken({
      userId: owner,
      organizationId: orgA,
      persona: 'BUSINESS_OWNER',
      resource: RESOURCE,
    });
    developerToken = await oauth.issueAssistantToken({
      userId: developer,
      organizationId: orgA,
      persona: 'BUSINESS_DEVELOPER',
      resource: RESOURCE,
    });
  });

  /** A request of one tool call, as the MCP server makes it. */
  const mcpRead = (token: string, path: string, call: { tool: string; id: string } | null) => {
    const request = ctx.http().get(path).set('Authorization', `Bearer ${token}`);
    return call ? request.set('X-OctaP-MCP-Tool', call.tool).set('X-OctaP-MCP-Call', call.id) : request;
  };
  const rows = () => ctx.db.select().from(schema.mcpToolCalls).orderBy(schema.mcpToolCalls.sequence);
  const trail = (credential: string, organizationId: string, query: Record<string, string> = {}) =>
    ctx
      .http()
      .get(`/v1/console/organizations/${organizationId}/mcp-tool-calls`)
      .query(query)
      .set('Authorization', `Bearer ${credential}`);
  const member = (id: string, suffix = '') => `/v1/console/organizations/${orgA}/members/${id}${suffix}`;

  it('records a tool call once, however many requests it makes', async () => {
    const call = { tool: 'get_member', id: randomUUID() };
    await Promise.all([
      mcpRead(ownerToken, member(memberA), call).expect(200),
      mcpRead(ownerToken, member(memberA, '/transactions'), call).expect(200),
      mcpRead(ownerToken, member(memberA, '/vouchers'), call).expect(200),
    ]);

    const recorded = await rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      organizationId: orgA,
      userId: owner,
      callId: call.id,
      persona: 'BUSINESS_OWNER',
      tool: 'get_member',
      outcome: 'SUCCESS',
      httpStatus: 200,
      targetType: null,
      confirmationId: null,
    });
    expect(recorded[0].clientId).toBe('octap-dashboard-assistant');
    expect(recorded[0].requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps a reused call id under another tool name as its own call', async () => {
    const id = randomUUID();
    await mcpRead(ownerToken, member(memberA), { tool: 'find_member', id }).expect(200);
    await mcpRead(ownerToken, member(memberA), { tool: 'get_member', id }).expect(200);
    await mcpRead(ownerToken, member(memberA), { tool: 'get_member', id }).expect(200);
    expect((await rows()).map((row) => row.tool).sort()).toEqual(['find_member', 'get_member']);
  });

  it('keeps the first failure of a call, and records refusals and route errors', async () => {
    const call = { tool: 'get_member', id: randomUUID() };
    await mcpRead(ownerToken, member(memberA), call).expect(200);
    await mcpRead(ownerToken, member(randomUUID()), call).expect(404);
    // Another organization's route: refused by the guard, recorded under the token's organization.
    await mcpRead(ownerToken, `/v1/console/organizations/${orgB}/members`, call).expect(403);

    // A persona check in the route itself: the refund policy is the Owner's.
    const denied = { tool: 'get_refund_policy', id: randomUUID() };
    await mcpRead(developerToken, `/v1/console/organizations/${orgA}/refund-policy`, denied).expect(403);
    const outside = { tool: 'list_members', id: randomUUID() };
    await mcpRead(ownerToken, `/v1/console/organizations/${orgB}/members`, outside).expect(403);

    const byCall = new Map((await rows()).map((row) => [row.callId, row]));
    expect(byCall.size).toBe(3);
    expect(byCall.get(call.id)).toMatchObject({ outcome: 'ERROR', httpStatus: 404 });
    expect(byCall.get(denied.id)).toMatchObject({ outcome: 'DENIED', httpStatus: 403, userId: developer });
    expect(byCall.get(outside.id)).toMatchObject({ organizationId: orgA, outcome: 'DENIED', httpStatus: 403 });
  });

  it('refuses an MCP request without a tool call, except the token check, and records nothing', async () => {
    await mcpRead(ownerToken, member(memberA), null).expect(400);
    await mcpRead(ownerToken, member(memberA), { tool: 'get_member', id: 'nope' }).expect(400);
    await mcpRead(ownerToken, '/v1/console/mcp/token', null).expect(200);
    expect(await rows()).toHaveLength(0);
    // A console sign-in is not an MCP call.
    await ctx.http().get(member(memberA)).set('Authorization', 'Bearer owner').expect(200);
    expect(await rows()).toHaveLength(0);
  });

  it("lets the Owner read the organization's trail, filtered and paged, and no one else", async () => {
    const first = { tool: 'get_member', id: randomUUID() };
    const second = { tool: 'find_member', id: randomUUID() };
    await mcpRead(ownerToken, member(memberA), first).expect(200);
    await mcpRead(developerToken, `/v1/console/organizations/${orgA}/members`, second).expect(200);
    await mcpRead(developerToken, `/v1/console/organizations/${orgA}/refund-policy`, {
      tool: 'get_refund_policy',
      id: randomUUID(),
    }).expect(403);

    const page = (await trail('owner', orgA, { limit: '2' }).expect(200)).body;
    expect(page.items.map((item: McpToolCallEntry) => item.tool)).toEqual(['get_refund_policy', 'find_member']);
    expect(page.items[1]).toMatchObject({
      callId: second.id,
      user: { id: developer, label: 'developer' },
      persona: 'BUSINESS_DEVELOPER',
      outcome: 'SUCCESS',
      httpStatus: 200,
      write: null,
    });
    const rest = (await trail('owner', orgA, { limit: '2', cursor: page.nextCursor }).expect(200)).body;
    expect(rest.items.map((item: McpToolCallEntry) => item.callId)).toEqual([first.id]);
    expect(rest.nextCursor).toBeNull();

    expect((await trail('owner', orgA, { outcome: 'DENIED' }).expect(200)).body.items).toHaveLength(1);
    expect((await trail('owner', orgA, { userId: owner }).expect(200)).body.items).toHaveLength(1);
    expect((await trail('owner', orgA, { tool: 'find_member' }).expect(200)).body.items).toHaveLength(1);
    await trail('owner', orgA, { tool: 'DROP TABLE' }).expect(400);
    await trail('owner', orgA, { unknown: 'x' }).expect(400);

    await trail('developer', orgA).expect(403);
    // Another organization's Owner sees only their own, empty, trail and can't use A's cursor.
    expect((await trail('owner-b', orgB).expect(200)).body.items).toEqual([]);
    await trail('owner-b', orgB, { cursor: page.nextCursor }).expect(400);
    await trail('owner-b', orgA).expect(403);
  });

  it('refuses any other change to a call, and deletion by the tenant role', async () => {
    const call = { tool: 'get_member', id: randomUUID() };
    await mcpRead(ownerToken, member(randomUUID()), call).expect(404);
    const where = eq(schema.mcpToolCalls.callId, call.id);
    // Even as the owner role, the trigger refuses: a failure stays, who and what never change.
    await expect(ctx.db.update(schema.mcpToolCalls).set({ outcome: 'SUCCESS' }).where(where)).rejects.toThrow();
    await expect(ctx.db.update(schema.mcpToolCalls).set({ tool: 'get_budget' }).where(where)).rejects.toThrow();
    // Core's time on a call only grows.
    await expect(ctx.db.update(schema.mcpToolCalls).set({ durationMs: -1 }).where(where)).rejects.toThrow();
    await expect(withTenant(ctx.db, orgA, (tx) => tx.delete(schema.mcpToolCalls).where(where))).rejects.toThrow();
    expect(await rows()).toHaveLength(1);
  });

  it('deletes calls older than a year', async () => {
    await mcpRead(ownerToken, member(memberA), { tool: 'get_member', id: randomUUID() }).expect(200);
    const old = { tool: 'get_budget', id: randomUUID() };
    await mcpRead(ownerToken, member(memberA), old).expect(200);
    // `occurred_at` can't be changed afterwards, so the old call goes in as written a year ago.
    const [kept] = await rows();
    await ctx.db.delete(schema.mcpToolCalls).where(eq(schema.mcpToolCalls.callId, old.id));
    await ctx.db.insert(schema.mcpToolCalls).values({
      ...kept,
      id: undefined,
      sequence: undefined,
      callId: old.id,
      occurredAt: new Date(Date.now() - 366 * 86_400_000),
    } as never);

    const worker = new McpToolCallRetentionWorker(ctx.app.get(McpToolCallsRepository));
    expect(await worker.sweepOnce()).toBe(1);
    expect((await rows()).map((row) => row.callId)).toEqual([kept.callId]);
  });
});
