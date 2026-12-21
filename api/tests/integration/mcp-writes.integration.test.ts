import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { EvidenceRepository } from '#infra/db/repositories/evidence.repository.js';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedCredential, seedMember, seedOrganization, seedProgram } from './support/db.js';

const REDIRECT = 'http://localhost:6274/oauth/callback';
const RESOURCE = 'http://localhost:4100/mcp';
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const NO_SUBMISSION = '00000000-0000-4000-8000-000000000000';
const reward = { code: 'coffee', title: 'Free coffee', discountType: 'FREE_ITEM', pointsCost: 100 };

describe('MCP writes: mcp:write, confirmation and idempotency (OCT-314)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ownerOf: string;
  let developerOf: string;
  let userId: string;
  let memberId: string;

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
    ownerOf = (await seedOrganization(ctx.db, { name: 'A Coffee' })).id;
    developerOf = (await seedOrganization(ctx.db, { name: 'B Bakery' })).id;
    await seedProgram(ctx.db, ownerOf);
    await seedProgram(ctx.db, developerOf);
    userId = (await ctx.http().post('/v1/console/auth/google').send({ idToken: 'owner' }).expect(201)).body.user.id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: ownerOf, systemUserId: userId, role: 'OWNER' },
      { organizationId: developerOf, systemUserId: userId, role: 'BUSINESS_DEVELOPER' },
    ]);
    memberId = (await seedMember(ctx.db, ownerOf)).memberId;
  });

  /** Signs in from a host that asks for `scope`, ticking "allow changes" or not, for one organization. */
  async function signIn(options: { scope: string; allowWrite: boolean; organizationId: string; host?: string }) {
    const clientId = (
      await ctx
        .http()
        .post('/oauth/register')
        .send({ client_name: options.host ?? 'Inspector', redirect_uris: [REDIRECT] })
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
        scope: options.scope,
        resource: RESOURCE,
      })
      .expect(200);
    const { requestId } = JSON.parse(
      /<script id="config" type="application\/json">(.*?)<\/script>/.exec(page.text)![1],
    );
    await ctx
      .http()
      .post('/oauth/authorize/google')
      .send({ requestId, credential: `owner|${requestId}` })
      .expect(200);
    const { redirectTo } = (
      await ctx
        .http()
        .post('/oauth/authorize/organization')
        .send({ requestId, organizationId: options.organizationId, allowWrite: options.allowWrite })
        .expect(200)
    ).body;
    const tokens = await ctx
      .http()
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: new URL(redirectTo).searchParams.get('code'),
        code_verifier: VERIFIER,
        client_id: clientId,
        redirect_uri: REDIRECT,
      })
      .expect(200);
    return { token: tokens.body.access_token as string, scope: tokens.body.scope as string, page: page.text };
  }

  const vouchers = (organizationId: string) => `/v1/console/organizations/${organizationId}/vouchers`;
  /** An MCP token as the MCP server sends it, naming the tool call it serves (OCT-296). */
  const mcpHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'X-OctaP-MCP-Tool': 'test_write',
    'X-OctaP-MCP-Call': randomUUID(),
  });

  const prepare = (token: string, organizationId: string, change: Record<string, unknown>) =>
    ctx
      .http()
      .post(`/v1/console/organizations/${organizationId}/mcp/confirmations`)
      .set(mcpHeaders(token))
      .send(change);
  const apply = (
    token: string,
    method: 'post' | 'patch',
    path: string,
    body: Record<string, unknown>,
    confirmationId?: string,
  ) => {
    const request = ctx.http()[method](path).set(mcpHeaders(token));
    return (confirmationId ? request.set('X-Mcp-Confirmation', confirmationId) : request).send(body);
  };

  it('keeps a connection read-only unless the user ticks "allow changes"', async () => {
    const asked = await signIn({ scope: 'mcp mcp:write', allowWrite: false, organizationId: ownerOf });
    expect(asked.page).toContain('id="allow-write"');
    expect(asked.scope).toBe('mcp');
    await prepare(asked.token, ownerOf, { method: 'POST', path: vouchers(ownerOf), body: reward, summary: 'x' }).expect(
      403,
    );
    await apply(asked.token, 'post', vouchers(ownerOf), reward, 'anything').expect(403);

    // A host that doesn't ask for mcp:write never gets the choice.
    const plain = await signIn({ scope: 'mcp', allowWrite: true, organizationId: ownerOf });
    expect(plain.page).not.toContain('id="allow-write"');
    expect(plain.scope).toBe('mcp');

    const allowed = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: ownerOf });
    expect(allowed.scope).toBe('mcp mcp:write');
    expect(
      (await ctx.http().get('/v1/console/mcp/token').set('Authorization', `Bearer ${allowed.token}`).expect(200)).body
        .scopes,
    ).toEqual(['mcp', 'mcp:write']);
  });

  it('makes a confirmed change once, and refuses unconfirmed, altered and other routes', async () => {
    const { token } = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: ownerOf });

    // A route that doesn't opt in, even with mcp:write.
    await apply(token, 'patch', `/v1/console/organizations/${ownerOf}/members/${memberId}`, {
      status: 'BLOCKED',
    }).expect(403);
    // No confirmation.
    await apply(token, 'post', vouchers(ownerOf), reward).expect(403);
    // Preparing only reaches this organization's console routes.
    await prepare(token, ownerOf, { method: 'POST', path: vouchers(developerOf), body: reward, summary: 'x' }).expect(
      400,
    );
    await prepare(token, ownerOf, { method: 'GET', path: vouchers(ownerOf), summary: 'x' }).expect(400);

    // An altered request is refused and changes nothing; the change stays pending as prepared (OCT-422).
    const altered = (
      await prepare(token, ownerOf, {
        method: 'POST',
        path: vouchers(ownerOf),
        body: reward,
        summary: 'Create coffee',
      }).expect(201)
    ).body.confirmationId as string;
    await apply(token, 'post', vouchers(ownerOf), { ...reward, pointsCost: 1 }, altered).expect(403);
    await ctx
      .http()
      .get(`/v1/console/organizations/${ownerOf}/mcp/confirmations/${altered}`)
      .set(mcpHeaders(token))
      .expect(200);

    const prepared = await prepare(token, ownerOf, {
      method: 'POST',
      path: vouchers(ownerOf),
      body: reward,
      summary: 'Create a draft voucher "Free coffee" for 100 points.',
    }).expect(201);
    const confirmationId = prepared.body.confirmationId as string;
    expect(prepared.body).toMatchObject({ method: 'POST', path: vouchers(ownerOf), body: reward });
    // The host reads it back to show the user.
    expect(
      (
        await ctx
          .http()
          .get(`/v1/console/organizations/${ownerOf}/mcp/confirmations/${confirmationId}`)
          .set(mcpHeaders(token))
          .expect(200)
      ).body.summary,
    ).toBe('Create a draft voucher "Free coffee" for 100 points.');
    // Another MCP host of the same user can't use it.
    const other = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: ownerOf, host: 'Claude' });
    await ctx
      .http()
      .get(`/v1/console/organizations/${ownerOf}/mcp/confirmations/${confirmationId}`)
      .set(mcpHeaders(other.token))
      .expect(404);

    const created = await apply(token, 'post', vouchers(ownerOf), reward, confirmationId).expect(201);
    expect(created.body).toMatchObject({ code: 'coffee', status: 'DRAFT' });
    // A retry gets the same answer and makes nothing new.
    const retried = await apply(token, 'post', vouchers(ownerOf), reward, confirmationId).expect(201);
    expect(retried.body.id).toBe(created.body.id);
    const rows = await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.organizationId, ownerOf));
    expect(rows).toHaveLength(1);

    // Recorded as the user, like a change from the console.
    const audit = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, ownerOf), eq(schema.auditLog.action, 'voucher.created')));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: 'USER', actorId: userId, targetId: created.body.id });
  });

  it("fills the trail row's write fields: the target, the confirmation and the call it closes (OCT-296)", async () => {
    const { token } = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: ownerOf });
    /** One `confirm_change` call, as the MCP server makes it: read the change back, then make it. */
    const confirmChange = async (method: 'post' | 'patch', path: string, body: Record<string, unknown>) => {
      const confirmationId = (
        await prepare(token, ownerOf, { method: method.toUpperCase(), path, body, summary: 'Change' }).expect(201)
      ).body.confirmationId as string;
      const call = { 'X-OctaP-MCP-Tool': 'confirm_change', 'X-OctaP-MCP-Call': randomUUID() };
      await ctx
        .http()
        .get(`/v1/console/organizations/${ownerOf}/mcp/confirmations/${confirmationId}`)
        .set(mcpHeaders(token))
        .set(call)
        .expect(200);
      const http = ctx.http();
      const response = await http[method](path)
        .set(mcpHeaders(token))
        .set(call)
        .set('X-Mcp-Confirmation', confirmationId)
        .send(body);
      const [row] = await ctx.db
        .select()
        .from(schema.mcpToolCalls)
        .where(eq(schema.mcpToolCalls.callId, call['X-OctaP-MCP-Call']));
      return { response, row, confirmationId, callId: call['X-OctaP-MCP-Call'] };
    };

    // A create: the id comes from the answer.
    const created = await confirmChange('post', vouchers(ownerOf), reward);
    expect(created.response.status).toBe(201);
    expect(created.row).toMatchObject({
      tool: 'confirm_change',
      outcome: 'SUCCESS',
      // A call's first request (the read-back) gives its status, unless a later one fails.
      httpStatus: 200,
      targetType: 'voucher',
      targetId: created.response.body.id,
      confirmationId: created.confirmationId,
      idempotencyKey: null,
    });
    // The audit log says an AI app made it (OCT-437): one row for the call, before the change's own,
    // in the same request and as the same user. It is in the day's sealed record like any audit row.
    const audit = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.organizationId, ownerOf))
      .orderBy(schema.auditLog.sequence);
    const made = audit.filter((entry) => entry.action === 'mcp.tool_call_made');
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({
      actorType: 'USER',
      actorId: userId,
      targetType: 'mcp_tool_call',
      targetId: created.callId,
      changes: { tool: 'confirm_change', client: 'Inspector' },
    });
    const change = audit.find((entry) => entry.action === 'voucher.created')!;
    expect(change.requestId).toBe(made[0].requestId);
    expect(made[0].sequence).toBeLessThan(change.sequence);
    const facts = await ctx.app
      .get(EvidenceRepository, { strict: false })
      .auditFacts(ctx.db, ownerOf, new Date(Date.now() - 3_600_000), new Date(Date.now() + 60_000));
    expect(facts.map((fact) => fact.action)).toEqual(expect.arrayContaining(['mcp.tool_call_made', 'voucher.created']));
    // A request outside a tool call (preparing the change) leaves no such row.
    expect(audit.filter((entry) => entry.action === 'mcp.tool_call_made' && entry.targetId !== created.callId)).toEqual(
      [],
    );

    // A change to one voucher: the id comes from the route. A failed change still names its target.
    const missing = randomUUID();
    const failed = await confirmChange('patch', `${vouchers(ownerOf)}/${missing}`, { title: 'Tea' });
    expect(failed.response.status).toBe(404);
    expect(failed.row).toMatchObject({
      outcome: 'ERROR',
      httpStatus: 404,
      targetType: 'voucher',
      targetId: missing,
      confirmationId: failed.confirmationId,
    });
    // The trail shows them to the Owner.
    const trail = await ctx
      .http()
      .get(`/v1/console/organizations/${ownerOf}/mcp-tool-calls`)
      .query({ tool: 'confirm_change' })
      .set('Authorization', 'Bearer owner')
      .expect(200);
    expect(trail.body.items.map((item: { write: unknown }) => item.write)).toEqual([
      { targetType: 'voucher', targetId: missing, confirmationId: failed.confirmationId, idempotencyKey: null },
      {
        targetType: 'voucher',
        targetId: created.response.body.id,
        confirmationId: created.confirmationId,
        idempotencyKey: null,
      },
    ]);
    // A read leaves them empty.
    expect(
      (await ctx.db.select().from(schema.mcpToolCalls).where(eq(schema.mcpToolCalls.tool, 'test_write'))).every(
        (row) => row.targetType === null && row.confirmationId === null,
      ),
    ).toBe(true);
  });

  it('refuses a change made in the console only before the user is asked to confirm it', async () => {
    const { token } = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: ownerOf });
    const member = `/v1/console/organizations/${ownerOf}/members/${memberId}`;
    for (const change of [
      { method: 'PATCH', path: member, body: { status: 'BLOCKED' } },
      // Express routes regardless of case, so the check does too.
      { method: 'PATCH', path: `/v1/console/organizations/${ownerOf}/MEMBERS/${memberId}`, body: { status: 'ACTIVE' } },
      { method: 'POST', path: `/v1/console/organizations/${ownerOf}/campaigns/${NO_SUBMISSION}/end` },
      { method: 'POST', path: `/v1/console/organizations/${ownerOf}/api-credentials`, body: { name: 'x' } },
    ]) {
      const refused = await prepare(token, ownerOf, { ...change, summary: 'x' }).expect(403);
      expect(refused.body.message).toContain('Do it in the OctaP console');
    }
    // Made directly, it is refused the same way, whatever confirmation it carries.
    const direct = await apply(token, 'patch', member, { status: 'BLOCKED' }, 'anything').expect(403);
    // The console blocks with no code since 2026-12-22, so the refusal names none.
    expect(direct.body.message).toBe(
      "Blocking or unblocking a member can't be done through an AI app. Do it in the OctaP console.",
    );
    const reverse = await prepare(token, ownerOf, {
      method: 'POST',
      path: `/v1/console/organizations/${ownerOf}/transactions/${NO_SUBMISSION}/reverse`,
      body: { reason: 'x' },
      summary: 'x',
    }).expect(403);
    expect(reverse.body.message).toContain('needs a code from your sign-in email');
    // A member's metadata needs no code.
    await prepare(token, ownerOf, {
      method: 'PATCH',
      path: member,
      body: { metadata: { tier: 'vip' } },
      summary: 'x',
    }).expect(201);
  });

  it('lets an Owner activate a voucher as they saw it while approval is required', async () => {
    const { token } = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: ownerOf });
    await ctx
      .http()
      .patch(`/v1/console/organizations/${ownerOf}/settings`)
      .set('Authorization', 'Bearer owner')
      .send({ voucherApprovalRequired: true })
      .expect(200);
    const confirmed = async (method: 'post' | 'patch', path: string, body: Record<string, unknown>) => {
      const prepared = await prepare(token, ownerOf, { method: method.toUpperCase(), path, body, summary: 'Change' });
      expect(prepared.status).toBe(201);
      return apply(token, method, path, body, prepared.body.confirmationId);
    };
    const created = await confirmed('post', vouchers(ownerOf), reward);
    expect(created.status).toBe(201);
    const path = `${vouchers(ownerOf)}/${created.body.id}`;

    // What activate_voucher sends: the voucher's updatedAt as the user saw it.
    const stale = await confirmed('patch', path, { status: 'ACTIVE', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' });
    expect(stale.status).toBe(409);
    const activated = await confirmed('patch', path, { status: 'ACTIVE', expectedUpdatedAt: created.body.updatedAt });
    expect(activated.status).toBe(200);
    expect(activated.body.publishStatus).toBe('PUBLISHING');
  });

  it('makes every part 2 change once confirmed, and keeps secrets and access control out of reach', async () => {
    const { token } = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: ownerOf });
    const org = `/v1/console/organizations/${ownerOf}`;
    const owner = { Authorization: 'Bearer owner' };
    const confirmed = async (
      method: 'post' | 'patch' | 'put' | 'delete',
      path: string,
      body: Record<string, unknown>,
    ) => {
      const prepared = await prepare(token, ownerOf, { method: method.toUpperCase(), path, body, summary: 'Change' });
      expect(prepared.status).toBe(201);
      const request = ctx.http()[method](path).set(mcpHeaders(token));
      return request.set('X-Mcp-Confirmation', prepared.body.confirmationId).send(body);
    };

    // Anything that returns a secret, or changes who has access, never opts in.
    const { credential } = await seedCredential(ctx.db, ownerOf, { scopes: ['read'] });
    const endpoint = (
      await ctx
        .http()
        .post(`${org}/webhooks/endpoints`)
        .set(owner)
        .send({ url: 'https://merchant.example/hooks' })
        .expect(201)
    ).body as { id: string };
    // Those that need a code from the user's email are refused before the user is asked to confirm.
    for (const [method, path, body] of [
      ['POST', `${org}/api-credentials`, { name: 'k', scopes: ['read'] }],
      ['POST', `${org}/invitations`, { email: 'new@example.com' }],
      ['PATCH', `${org}/members/${memberId}`, { status: 'BLOCKED' }],
      ['POST', `${org}/webhooks/endpoints`, { url: 'https://merchant.example/x' }],
      ['POST', `${org}/webhooks/endpoints/${endpoint.id}/rotate-secret`, {}],
    ] as const)
      expect(
        (await prepare(token, ownerOf, { method, path, body, summary: 'Change' }).expect(403)).body.message,
      ).toContain('Do it in the OctaP console');
    for (const [method, path, body] of [['patch', `${org}/staff/${userId}`, { status: 'SUSPENDED' }]] as const) {
      const refused = await confirmed(method, path, body);
      expect(refused.status).toBe(403);
      expect(refused.body.message).toBe('MCP access cannot make this change');
    }

    expect((await confirmed('patch', `${org}/settings`, { voucherApprovalRequired: true })).status).toBe(200);
    expect((await confirmed('patch', `${org}/profile`, { name: 'A Coffee House' })).status).toBe(200);
    const policy = {
      allowUnused: true,
      allowExpired: true,
      allowRedeemed: false,
      restockUnused: true,
      refundWindowDays: 30,
    };
    expect((await confirmed('put', `${org}/refund-policy`, { ...policy, reason: 'Tet' })).body).toMatchObject({
      allowExpired: true,
      refundWindowDays: 30,
    });
    expect((await confirmed('patch', `${org}/members/${memberId}`, { metadata: { tier: 'vip' } })).status).toBe(200);
    expect((await confirmed('patch', `${org}/api-credentials/${credential.id}`, { name: 'Till 2' })).status).toBe(200);
    expect([200, 204]).toContain((await confirmed('delete', `${org}/api-credentials/${credential.id}`, {})).status);
    const tested = await confirmed('post', `${org}/webhooks/endpoints/${endpoint.id}/test`, { message: 'Till 2' });
    expect(tested.body).toMatchObject({ eventType: 'webhook.test', status: 'PENDING' });
    // Turning a webhook off and on, and choosing its events, need no code: MCP may.
    expect((await confirmed('post', `${org}/webhooks/endpoints/${endpoint.id}/disable`, {})).status).toBe(201);
    expect((await confirmed('post', `${org}/webhooks/endpoints/${endpoint.id}/enable`, {})).status).toBe(201);
    expect(
      (await confirmed('patch', `${org}/webhooks/endpoints/${endpoint.id}`, { eventTypes: ['credits.earned'] })).status,
    ).toBe(200);

    const imported = await confirmed('post', `${org}/voucher-batches`, { name: 'Tet', items: [reward] });
    expect(imported.status).toBe(201);
    expect(imported.body.items).toMatchObject([{ code: 'coffee', status: 'created' }]);
    // Archiving a batch needs no code: MCP may.
    expect((await confirmed('post', `${org}/voucher-batches/${imported.body.batch.id}/archive`, {})).status).toBe(201);

    const audit = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, ownerOf));
    expect(audit.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        'organization.settings_updated',
        'organization.profile_updated',
        'refund_policy.published',
        'api_key.renamed',
        'api_key.revoked',
        'webhook_endpoint.disabled',
        'webhook_endpoint.enabled',
      ]),
    );
    expect(audit.every((row) => row.actorType === 'USER' && row.actorId === userId)).toBe(true);
  });

  it('makes every campaign change once confirmed, as the user, with the persona rules (part 3)', async () => {
    const { token } = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: ownerOf });
    const campaigns = `/v1/console/organizations/${ownerOf}/campaigns`;
    const at = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
    const confirmed = async (path: string, body: Record<string, unknown>, as = token, org = ownerOf) => {
      const prepared = await prepare(as, org, { method: 'POST', path, body, summary: 'Change' });
      expect(prepared.status).toBe(201);
      return apply(as, 'post', path, body, prepared.body.confirmationId);
    };

    // Without a confirmation, a campaign route refuses an MCP token like any other.
    await apply(token, 'post', campaigns, { name: 'x', startsAt: at(0), endsAt: at(48) }).expect(403);

    const created = await confirmed(campaigns, {
      name: 'Weekend 2x',
      startsAt: at(0),
      endsAt: at(48),
      multiplierBps: 20_000,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'DRAFT', multiplierBps: 20_000 });
    const id = created.body.id as string;

    // A voucher made through MCP joins it.
    const joined = await confirmed(vouchers(ownerOf), { ...reward, campaignId: id });
    expect(joined.body).toMatchObject({ campaignId: id, status: 'DRAFT' });

    for (const [action, status] of [
      ['activate', 'ACTIVE'],
      ['pause', 'PAUSED'],
      ['resume', 'ACTIVE'],
    ] as const) {
      const moved = await confirmed(`${campaigns}/${id}/${action}`, {});
      expect(moved.status).toBe(201);
      expect(moved.body.status).toBe(status);
    }
    // Archiving its vouchers needs no code: MCP may.
    expect((await confirmed(`${campaigns}/${id}/vouchers/archive`, {})).status).toBe(201);
    // Ending or archiving it needs a code from the user's email: only in the console.
    for (const action of ['end', 'archive'])
      await prepare(token, ownerOf, { method: 'POST', path: `${campaigns}/${id}/${action}`, summary: 'x' }).expect(403);

    const audit = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, ownerOf), eq(schema.auditLog.targetId, id)));
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.every((row) => row.actorType === 'USER' && row.actorId === userId)).toBe(true);

    // A Developer creates one, but Core keeps activating it an Owner's.
    const developer = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: developerOf });
    const theirs = `/v1/console/organizations/${developerOf}/campaigns`;
    const draft = await confirmed(
      theirs,
      { name: 'Draft', startsAt: at(0), endsAt: at(48) },
      developer.token,
      developerOf,
    );
    expect(draft.status).toBe(201);
    const activate = await confirmed(`${theirs}/${draft.body.id}/activate`, {}, developer.token, developerOf);
    expect(activate.status).toBe(403);
  });

  it("keeps Core's persona rules: a Developer can't approve through MCP", async () => {
    const { token } = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: developerOf });
    const draft = (
      await prepare(token, developerOf, {
        method: 'POST',
        path: vouchers(developerOf),
        body: reward,
        summary: 'Create',
      }).expect(201)
    ).body;
    const voucherId = (await apply(token, 'post', vouchers(developerOf), reward, draft.confirmationId).expect(201)).body
      .id;
    const approve = `${vouchers(developerOf)}/${voucherId}/approve`;
    const decision = (
      await prepare(token, developerOf, {
        method: 'POST',
        path: approve,
        body: { approvalRequestId: NO_SUBMISSION },
        summary: 'Approve',
      }).expect(201)
    ).body;
    await apply(token, 'post', approve, { approvalRequestId: NO_SUBMISSION }, decision.confirmationId).expect(403);
  });
  it('drives the sandbox once confirmed, as a Developer, and never issues it a key (OCT-433)', async () => {
    const devMember = (await seedMember(ctx.db, developerOf)).memberId;
    await seedCredential(ctx.db, developerOf, { environment: 'SANDBOX' });
    const { token } = await signIn({ scope: 'mcp mcp:write', allowWrite: true, organizationId: developerOf });
    const sandbox = `/v1/console/organizations/${developerOf}/sandbox`;
    const confirmed = async (method: 'post' | 'delete', path: string, body: Record<string, unknown>) => {
      const prepared = await prepare(token, developerOf, {
        method: method.toUpperCase(),
        path,
        body,
        summary: 'Change',
      });
      expect(prepared.status).toBe(201);
      const request = ctx.http()[method](path).set(mcpHeaders(token));
      return request.set('X-Mcp-Confirmation', prepared.body.confirmationId).send(body);
    };

    const earnPath = `${sandbox}/members/${devMember}/earn`;
    await ctx.http().post(earnPath).set(mcpHeaders(token)).send({ purchaseAmount: 10_000 }).expect(403);
    expect((await confirmed('post', earnPath, { purchaseAmount: 10_000 })).body).toMatchObject({ isSandbox: true });
    const redeemed = await confirmed('post', `${sandbox}/members/${devMember}/redeem`, {
      pointsAmount: 50,
      discountAmount: 5000,
      currency: 'VND',
    });
    expect(redeemed.status).toBe(201);
    expect((await confirmed('delete', sandbox, {})).body).toMatchObject({ isSandbox: true, transactionsCleared: 2 });

    // Issuing a key returns its secret: never through MCP, sandbox or not.
    const keyPath = `/v1/console/organizations/${developerOf}/api-credentials`;
    const key = { name: 'demo', scope: 'write', environment: 'SANDBOX' };
    await prepare(token, developerOf, { method: 'POST', path: keyPath, body: key, summary: 'Change' }).expect(403);
  });
});
