import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { UnauthorizedException } from '@nestjs/common';
import { McpConfirmationService } from '#domain/mcp-auth/mcp-confirmation.service.js';
import { McpOAuthService } from '#domain/mcp-auth/mcp-oauth.service.js';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedOrganization } from './support/db.js';

const RESOURCE = 'https://mcp.octap.test/mcp';
const ACTORS = ['owner', 'developer', 'other'] as const;
type Actor = (typeof ACTORS)[number];
const VOUCHER = { code: 'DEC50', title: 'December 50k', discountType: 'FREE_ITEM', pointsCost: 100 };

describe('the user confirms a change the dashboard assistant prepared (OCT-422)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let ids: Record<Actor, string>;
  const google = {
    verify: async (token: string) => {
      if (!(ACTORS as readonly string[]).includes(token)) throw new UnauthorizedException();
      return {
        subject: token,
        email: `${token}@example.com`,
        fullName: token,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  };
  const vouchers = () => `/v1/console/organizations/${orgId}/vouchers`;
  const confirmationPath = (id: string) => `/v1/console/organizations/${orgId}/assistant/confirmations/${id}`;
  /** The assistant's token for one user, as Core issues it for a turn. */
  const assistantToken = (actor: Actor, persona: 'BUSINESS_OWNER' | 'BUSINESS_DEVELOPER') =>
    ctx.app
      .get(McpOAuthService)
      .issueAssistantToken({ userId: ids[actor], organizationId: orgId, persona, resource: RESOURCE });
  const mcp = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'X-OctaP-MCP-Tool': 'create_voucher',
    'X-OctaP-MCP-Call': randomUUID(),
  });
  /** What a write tool does through the assistant's token: prepare the change, nothing more. */
  const prepare = async (token: string, path: string, body: Record<string, unknown>, method = 'POST') =>
    (
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/mcp/confirmations`)
        .set(mcp(token))
        .send({ method, path, body, summary: `Create the draft voucher ${String(body.code ?? '')}` })
        .expect(201)
    ).body as { confirmationId: string; summary: string };
  /** The user's Confirm: their own console request, signed in with Google, carrying the confirmation. */
  const confirm = (actor: Actor, id: string, body: Record<string, unknown> = VOUCHER, path = vouchers()) =>
    ctx.http().post(path).set('Authorization', `Bearer ${actor}`).set('X-Assistant-Confirmation', id).send(body);
  const created = () => ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.organizationId, orgId));

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    vi.stubEnv('MCP_OAUTH_ISSUER_URL', 'http://127.0.0.1:3000');
    vi.stubEnv('MCP_OAUTH_SIGNING_KEY', Buffer.alloc(32, 3).toString('base64'));
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
    ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgId, systemUserId: ids.other, role: 'OWNER' },
    ]);
  });

  it("gives the assistant's token mcp:write, so it can prepare a change", async () => {
    const token = await assistantToken('owner', 'BUSINESS_OWNER');
    const prepared = await prepare(token, vouchers(), VOUCHER);
    expect(prepared.summary).toContain('DEC50');
    expect(await created()).toEqual([]);
  });

  it('never lets the assistant make the change itself, even with the confirmation id', async () => {
    const token = await assistantToken('owner', 'BUSINESS_OWNER');
    const { confirmationId } = await prepare(token, vouchers(), VOUCHER);
    const refused = await ctx
      .http()
      .post(vouchers())
      .set(mcp(token))
      .set('X-Mcp-Confirmation', confirmationId)
      .send(VOUCHER)
      .expect(403);
    expect(refused.body.message).toMatch(/the user confirms it in the chat/);
    expect(await created()).toEqual([]);
    // Refused before it was used: the user can still confirm it.
    await confirm('owner', confirmationId).expect(201);
  });

  it("makes the change on the user's Confirm, once, as the user, and a second click changes nothing", async () => {
    const token = await assistantToken('owner', 'BUSINESS_OWNER');
    const { confirmationId } = await prepare(token, vouchers(), VOUCHER);

    const shown = (
      await ctx.http().get(confirmationPath(confirmationId)).set('Authorization', 'Bearer owner').expect(200)
    ).body;
    expect(shown).toMatchObject({ confirmationId, method: 'POST', path: vouchers(), body: VOUCHER });

    // Waiting for this user, through the assistant, in this organization: what the answer check reads.
    const waiting = () =>
      ctx.app
        .get(McpConfirmationService)
        .hasPending({ userId: ids.owner, organizationId: orgId, clientId: 'octap-dashboard-assistant' });
    expect(await waiting()).toBe(true);
    const made = (await confirm('owner', confirmationId).expect(201)).body;
    expect(await waiting()).toBe(false);
    const again = (await confirm('owner', confirmationId).expect(201)).body;
    expect(again.id).toBe(made.id);
    expect(await created()).toHaveLength(1);

    const audit = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, 'voucher.created')));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: 'USER', actorId: ids.owner, targetId: made.id });

    // Once made, it's no longer pending.
    await ctx.http().get(confirmationPath(confirmationId)).set('Authorization', 'Bearer owner').expect(404);
  });

  it('applies only the change that was prepared, for the user it was prepared for', async () => {
    const token = await assistantToken('owner', 'BUSINESS_OWNER');
    const first = await prepare(token, vouchers(), VOUCHER);
    // Another user of the same organization can't see, confirm or cancel it.
    await ctx.http().get(confirmationPath(first.confirmationId)).set('Authorization', 'Bearer other').expect(404);
    await ctx.http().delete(confirmationPath(first.confirmationId)).set('Authorization', 'Bearer other').expect(404);
    await confirm('other', first.confirmationId).expect(403);
    // An altered request is refused, and changes nothing.
    const second = await prepare(token, vouchers(), VOUCHER);
    await confirm('owner', second.confirmationId, { ...VOUCHER, pointsCost: 1 }).expect(403);
    expect(await created()).toEqual([]);
    // Neither refusal used the change up: its user can still confirm it, as prepared.
    expect((await confirm('owner', second.confirmationId).expect(201)).body.pointsCost).toBe(VOUCHER.pointsCost);
  });

  it('keeps a change pending when making it is refused, and tells the real reason again', async () => {
    const token = await assistantToken('owner', 'BUSINESS_OWNER');
    const first = await prepare(token, vouchers(), VOUCHER);
    const twin = await prepare(token, vouchers(), VOUCHER);
    await confirm('owner', first.confirmationId).expect(201);
    // The code is taken now: the route refuses, and the second press says so again instead of "already made".
    const refused = (await confirm('owner', twin.confirmationId)).body;
    const again = (await confirm('owner', twin.confirmationId)).body;
    expect(refused.statusCode).toBe(409);
    expect(refused.message).not.toMatch(/already made/);
    expect(again).toEqual(refused);
    expect(await created()).toHaveLength(1);
    // Still pending, so the user can cancel it.
    await ctx.http().get(confirmationPath(twin.confirmationId)).set('Authorization', 'Bearer owner').expect(200);
    await ctx.http().delete(confirmationPath(twin.confirmationId)).set('Authorization', 'Bearer owner').expect(200);
  });

  it('drops a cancelled change: Confirm afterwards changes nothing', async () => {
    const token = await assistantToken('owner', 'BUSINESS_OWNER');
    const { confirmationId } = await prepare(token, vouchers(), VOUCHER);
    await ctx.http().delete(confirmationPath(confirmationId)).set('Authorization', 'Bearer owner').expect(200);
    await ctx.http().delete(confirmationPath(confirmationId)).set('Authorization', 'Bearer owner').expect(404);
    await confirm('owner', confirmationId).expect(409);
    expect(await created()).toEqual([]);
  });

  it("still checks the user's persona when they confirm: a Business Developer can't approve", async () => {
    const ownerToken = await assistantToken('owner', 'BUSINESS_OWNER');
    const draft = await prepare(ownerToken, vouchers(), VOUCHER);
    const voucherId = (await confirm('owner', draft.confirmationId).expect(201)).body.id;
    const approve = `${vouchers()}/${voucherId}/approve`;
    const body = { approvalRequestId: '00000000-0000-4000-8000-000000000000' };
    const token = await assistantToken('developer', 'BUSINESS_DEVELOPER');
    const decision = await prepare(token, approve, body);
    const refused = (await confirm('developer', decision.confirmationId, body, approve).expect(403)).body;
    // Refused by the route, not used up: a second press gives the same reason.
    expect((await confirm('developer', decision.confirmationId, body, approve).expect(403)).body).toEqual(refused);
  });

  it('refuses a confirmation on a route the assistant cannot change, and the routes to an MCP token', async () => {
    const token = await assistantToken('owner', 'BUSINESS_OWNER');
    const { confirmationId } = await prepare(token, vouchers(), VOUCHER);
    await ctx
      .http()
      .get(vouchers())
      .set('Authorization', 'Bearer owner')
      .set('X-Assistant-Confirmation', confirmationId)
      .expect(400);
    // Only the user, signed in with Google, sees or cancels what the assistant prepared.
    await ctx.http().get(confirmationPath(confirmationId)).set(mcp(token)).expect(403);
    await ctx.http().delete(confirmationPath(confirmationId)).set(mcp(token)).expect(403);
    await confirm('owner', confirmationId).expect(201);
  });
});
