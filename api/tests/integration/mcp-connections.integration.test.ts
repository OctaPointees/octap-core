import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { McpConnection } from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { McpOAuthService } from '#domain/mcp-auth/mcp-oauth.service.js';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedOrganization } from './support/db.js';

const REDIRECT = 'http://localhost:6274/oauth/callback';
const RESOURCE = 'http://localhost:4100/mcp';
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe('Connected MCP apps (OCT-305)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let redis: Redis;
  let orgA: string;
  let orgB: string;
  let owner: string;
  let other: string;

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
    redis = ctx.app.get<Redis>(REDIS_CLIENT);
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
    orgB = (await seedOrganization(ctx.db, { name: 'B Bakery' })).id;
    const signIn = async (subject: string) =>
      (await ctx.http().post('/v1/console/auth/google').send({ idToken: subject }).expect(201)).body.user.id as string;
    owner = await signIn('owner');
    other = await signIn('other');
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgA, systemUserId: owner, role: 'OWNER' },
      { organizationId: orgB, systemUserId: owner, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgA, systemUserId: other, role: 'BUSINESS_DEVELOPER' },
    ]);
  });

  /** Signs `subject` in from a host named `clientName`, for `organizationId`, through the browser flow. */
  async function connect(subject: string, clientName: string, organizationId: string) {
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
      })
      .expect(200);
    const { requestId } = JSON.parse(
      /<script id="config" type="application\/json">(.*?)<\/script>/.exec(page.text)![1],
    );
    let step = (
      await ctx
        .http()
        .post('/oauth/authorize/google')
        .send({ requestId, credential: `${subject}|${requestId}` })
        .expect(200)
    ).body;
    if (!step.redirectTo)
      step = (await ctx.http().post('/oauth/authorize/organization').send({ requestId, organizationId }).expect(200))
        .body;
    const code = new URL(step.redirectTo).searchParams.get('code')!;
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

  const asConsole = (subject: string) => ({
    list: (query: Record<string, string> = {}) =>
      ctx.http().get('/v1/console/mcp/connections').query(query).set('Authorization', `Bearer ${subject}`),
    signOut: (id: string) =>
      ctx.http().delete(`/v1/console/mcp/connections/${id}`).set('Authorization', `Bearer ${subject}`),
    signOutAll: () => ctx.http().delete('/v1/console/mcp/connections').set('Authorization', `Bearer ${subject}`),
  });
  const check = (token: string) => ctx.http().get('/v1/console/mcp/token').set('Authorization', `Bearer ${token}`);

  it('lists the hosts signed in as the user, without any token, and signs one out', async () => {
    const inspector = await connect('owner', 'MCP Inspector', orgA);
    const claude = await connect('owner', 'Claude Code', orgB);
    const list = await asConsole('owner').list().expect(200);
    const items = list.body.items as McpConnection[];
    expect(items).toHaveLength(2);
    // Newest sign-in first.
    expect(items.map((item) => item.clientName)).toEqual(['Claude Code', 'MCP Inspector']);
    expect(items[0]).toMatchObject({
      organization: { id: orgB, name: 'B Bakery' },
      persona: 'BUSINESS_DEVELOPER',
      canMakeChanges: false,
    });
    expect(items[1]).toMatchObject({ organization: { id: orgA, name: 'A Coffee' }, persona: 'BUSINESS_OWNER' });
    const lifetime = Date.parse(items[1].expiresAt) - Date.parse(items[1].signedInAt);
    expect(lifetime).toBeGreaterThan(3599_000);
    expect(lifetime).toBeLessThanOrEqual(3600_000);
    for (const secret of [inspector, claude, sha256(inspector), sha256(claude)])
      expect(list.text).not.toContain(secret);

    const onlyA = (await asConsole('owner').list({ organizationId: orgA }).expect(200)).body.items;
    expect(onlyA.map((item: McpConnection) => item.clientName)).toEqual(['MCP Inspector']);
    await asConsole('owner').list({ organizationId: 'nope' }).expect(400);

    expect((await asConsole('owner').signOut(items[1].id).expect(200)).body).toEqual({ signedOut: 1 });
    await check(inspector).expect(401);
    await check(claude).expect(200);
    expect((await asConsole('owner').list().expect(200)).body.items).toHaveLength(1);
    await asConsole('owner').signOut(items[1].id).expect(404);
  });

  it('signs out every connection of the user, and only theirs', async () => {
    const first = await connect('owner', 'Claude Code', orgA);
    const second = await connect('owner', 'Claude Desktop', orgA);
    const theirs = await connect('other', 'Cursor', orgA);
    expect((await asConsole('owner').signOutAll().expect(200)).body).toEqual({ signedOut: 2 });
    await check(first).expect(401);
    await check(second).expect(401);
    await check(theirs).expect(200);
    expect((await asConsole('owner').list().expect(200)).body.items).toEqual([]);
  });

  it("never shows or signs out another user's connection", async () => {
    await connect('owner', 'Claude Code', orgA);
    const [mine] = (await asConsole('owner').list().expect(200)).body.items as McpConnection[];
    expect((await asConsole('other').list().expect(200)).body.items).toEqual([]);
    await asConsole('other').signOut(mine.id).expect(404);
    expect((await asConsole('other').signOutAll().expect(200)).body).toEqual({ signedOut: 0 });
    expect((await asConsole('owner').list().expect(200)).body.items).toHaveLength(1);
  });

  it('leaves out revoked, expired and no-longer-authorized connections, and assistant tokens', async () => {
    const revoked = await connect('owner', 'Revoked host', orgA);
    await ctx.http().post('/oauth/revoke').type('form').send({ token: revoked }).expect(200);

    const expired = await connect('owner', 'Expired host', orgA);
    const key = `mcp-oauth:token:${sha256(expired)}`;
    const record = JSON.parse((await redis.get(key))!);
    await redis.set(key, JSON.stringify({ ...record, expiresAt: Math.floor(Date.now() / 1000) - 1 }), 'EX', 60);

    const developer = await connect('owner', 'Developer host', orgB);
    await ctx.db
      .update(schema.organizationMemberships)
      .set({ status: 'INACTIVE' })
      .where(
        and(
          eq(schema.organizationMemberships.organizationId, orgB),
          eq(schema.organizationMemberships.systemUserId, owner),
        ),
      );

    await ctx.app.get(McpOAuthService).issueAssistantToken({
      userId: owner,
      organizationId: orgA,
      persona: 'BUSINESS_OWNER',
      resource: RESOURCE,
    });
    const kept = await connect('owner', 'Kept host', orgA);

    const items = (await asConsole('owner').list().expect(200)).body.items as McpConnection[];
    expect(items.map((item) => item.clientName)).toEqual(['Kept host']);
    // The listing ended the connection whose membership is gone, and pruned the index.
    expect(await redis.exists(`mcp-oauth:token:${sha256(developer)}`)).toBe(0);
    expect(await redis.zrange(`mcp-oauth:user:${owner}`, '0', '-1')).toEqual([sha256(kept)]);
  });

  it('refuses an MCP token on both routes', async () => {
    const token = await connect('owner', 'Claude Code', orgA);
    const [connection] = (await asConsole('owner').list().expect(200)).body.items as McpConnection[];
    await ctx.http().get('/v1/console/mcp/connections').set('Authorization', `Bearer ${token}`).expect(403);
    await ctx
      .http()
      .delete(`/v1/console/mcp/connections/${connection.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(403);
    await ctx.http().delete('/v1/console/mcp/connections').set('Authorization', `Bearer ${token}`).expect(403);
    await check(token).expect(200);
  });
});
