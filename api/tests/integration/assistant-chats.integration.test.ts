import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AssistantChat, AssistantChatPage } from '@octap/contracts';
import { eq } from 'drizzle-orm';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedOrganization } from './support/db.js';

describe('Assistant saved chats', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgA: string;
  let orgB: string;
  let owner: string;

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
    await resetDb(ctx.db);
    orgA = (await seedOrganization(ctx.db, { name: 'A Coffee' })).id;
    orgB = (await seedOrganization(ctx.db, { name: 'B Bakery' })).id;
    const signIn = async (subject: string) =>
      (await ctx.http().post('/v1/console/auth/google').send({ idToken: subject }).expect(201)).body.user.id as string;
    owner = await signIn('owner');
    const developer = await signIn('developer');
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgA, systemUserId: owner, role: 'OWNER' },
      { organizationId: orgA, systemUserId: developer, role: 'BUSINESS_DEVELOPER' },
    ]);
  });

  const base = (organizationId: string) => `/v1/console/organizations/${organizationId}/assistant/chats`;
  const as = (user: string) => ({ Authorization: `Bearer ${user}` });
  const iso = (ms: number) => new Date(ms).toISOString();
  const details = (updatedAt = Date.now(), title = 'Top members') => ({
    title,
    createdAt: iso(updatedAt - 1),
    updatedAt: iso(updatedAt),
  });
  const question = (text: string) => ({ role: 'user', text, at: Date.now() });
  const answer = (text: string) => ({
    role: 'assistant',
    text,
    tools: [{ name: 'find_member', failed: false, id: 'call-1' }],
    confirmations: [{ confirmationId: 'conf-1', state: 'done' }],
    startedAt: Date.now(),
    durationMs: 1200,
  });

  it('saves a chat in pieces, and reads it back as sent', async () => {
    const id = randomUUID();
    await ctx
      .http()
      .put(`${base(orgA)}/${id}`)
      .set(as('developer'))
      .send(details())
      .expect(200);
    await ctx
      .http()
      .put(`${base(orgA)}/${id}/turns`)
      .set(as('developer'))
      .send({ from: 0, turns: [question('Who spent most?'), answer('Lan.')] })
      .expect(200);
    // The card's state changed: only that answer is sent again.
    const changed = { ...answer('Lan.'), confirmations: [{ confirmationId: 'conf-1', state: 'cancelled' }] };
    const saved = await ctx
      .http()
      .put(`${base(orgA)}/${id}/turns`)
      .set(as('developer'))
      .send({ from: 1, turns: [changed, question('And second?')] })
      .expect(200);
    expect(saved.body).toMatchObject({ id, title: 'Top members', turnCount: 3 });

    const chat = (
      await ctx
        .http()
        .get(`${base(orgA)}/${id}`)
        .set(as('developer'))
        .expect(200)
    ).body as AssistantChat;
    expect(chat.turns).toEqual([
      expect.objectContaining({ text: 'Who spent most?' }),
      changed,
      expect.objectContaining({ text: 'And second?' }),
    ]);

    // Asking an earlier question again drops what came after it.
    await ctx
      .http()
      .put(`${base(orgA)}/${id}/turns`)
      .set(as('developer'))
      .send({ from: 0, turns: [question('Who visited most?')] })
      .expect(200);
    const again = (
      await ctx
        .http()
        .get(`${base(orgA)}/${id}`)
        .set(as('developer'))
        .expect(200)
    ).body as AssistantChat;
    expect(again.turns.map((turn) => turn.text)).toEqual(['Who visited most?']);
  });

  it('lists the newest first, in pages, with details changed in place', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const start = Date.now() - 10_000;
    for (const [index, id] of ids.entries())
      await ctx
        .http()
        .put(`${base(orgA)}/${id}`)
        .set(as('owner'))
        .send(details(start + index, `Chat ${index}`))
        .expect(200);
    // Renamed and archived; its first save's createdAt stays.
    await ctx
      .http()
      .put(`${base(orgA)}/${ids[0]}`)
      .set(as('owner'))
      .send({ title: 'Renamed', archived: true, createdAt: iso(0), updatedAt: iso(start + 5) })
      .expect(200);

    const first = (await ctx.http().get(base(orgA)).query({ limit: '2' }).set(as('owner')).expect(200))
      .body as AssistantChatPage;
    expect(first.items.map((chat) => chat.title)).toEqual(['Renamed', 'Chat 2']);
    expect(first.items[0]).toMatchObject({ archived: true, createdAt: iso(start - 1), turnCount: 0 });
    const second = (
      await ctx.http().get(base(orgA)).query({ limit: '2', cursor: first.nextCursor! }).set(as('owner')).expect(200)
    ).body as AssistantChatPage;
    expect(second).toEqual({ items: [expect.objectContaining({ title: 'Chat 1' })], nextCursor: null });
  });

  it("keeps each user's chats their own", async () => {
    const id = randomUUID();
    await ctx
      .http()
      .put(`${base(orgA)}/${id}`)
      .set(as('owner'))
      .send(details())
      .expect(200);
    // Same id from another user: their own chat, never the Owner's.
    await ctx
      .http()
      .put(`${base(orgA)}/${id}`)
      .set(as('developer'))
      .send(details(Date.now(), 'Mine'))
      .expect(200);
    await ctx
      .http()
      .get(`${base(orgA)}/${id}`)
      .set(as('owner'))
      .expect(200, /Top members/);
    await ctx
      .http()
      .delete(`${base(orgA)}/${id}`)
      .set(as('developer'))
      .expect(200, { id, deleted: true });
    await ctx
      .http()
      .get(`${base(orgA)}/${id}`)
      .set(as('owner'))
      .expect(200);
    await ctx
      .http()
      .get(`${base(orgA)}/${id}`)
      .set(as('developer'))
      .expect(404);
    // Not a member of B.
    await ctx.http().get(base(orgB)).set(as('owner')).expect(403);
    // Suspended from A since signing in: refused at once, checked again on every request.
    await ctx.db
      .update(schema.organizationMemberships)
      .set({ status: 'SUSPENDED' })
      .where(eq(schema.organizationMemberships.systemUserId, owner));
    await ctx
      .http()
      .get(`${base(orgA)}/${id}`)
      .set(as('owner'))
      .expect(403);
  });

  it('refuses a gap, a missing chat, and a new chat past the limit', async () => {
    const id = randomUUID();
    await ctx
      .http()
      .put(`${base(orgA)}/${id}/turns`)
      .set(as('owner'))
      .send({ from: 0, turns: [] })
      .expect(404);
    await ctx
      .http()
      .put(`${base(orgA)}/${id}`)
      .set(as('owner'))
      .send(details())
      .expect(200);
    await ctx
      .http()
      .put(`${base(orgA)}/${id}/turns`)
      .set(as('owner'))
      .send({ from: 1, turns: [question('Hi')] })
      .expect(409);

    const now = Date.now();
    await ctx.db.insert(schema.assistantChats).values(
      Array.from({ length: 499 }, () => ({
        organizationId: orgA,
        userId: owner,
        chatId: randomUUID(),
        title: 'x',
        turns: [],
        turnCount: 0,
        createdAt: new Date(now),
        updatedAt: new Date(now),
      })),
    );
    await ctx
      .http()
      .put(`${base(orgA)}/${randomUUID()}`)
      .set(as('owner'))
      .send(details())
      .expect(409);
    // An existing chat can still be saved.
    await ctx
      .http()
      .put(`${base(orgA)}/${id}`)
      .set(as('owner'))
      .send(details())
      .expect(200);
  });
});
