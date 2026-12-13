import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { AssistantUsageRecord, AssistantUsageSummary } from '@octap/contracts';
import { AssistantUsageRepository } from '#infra/db/repositories/assistant-usage.repository.js';
import { withTenant } from '#infra/db/rls.js';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedOrganization } from './support/db.js';

describe('Assistant token usage', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgA: string;
  let orgB: string;
  let owner: string;
  let developer: string;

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
    developer = await signIn('developer');
    const ownerB = await signIn('owner-b');
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgA, systemUserId: owner, role: 'OWNER' },
      { organizationId: orgA, systemUserId: developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgB, systemUserId: ownerB, role: 'OWNER' },
    ]);
  });

  const turn = (overrides: Partial<AssistantUsageRecord> = {}): AssistantUsageRecord => ({
    organizationId: orgA,
    userId: owner,
    persona: 'BUSINESS_OWNER',
    requestId: randomUUID(),
    model: 'gpt-test',
    outcome: 'complete',
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 40,
    modelCalls: 1,
    partial: false,
    toolCalls: 2,
    ...overrides,
  });
  /** Records a turn, then moves it to `at`: rows are stamped by the database. */
  const recordAt = async (entry: AssistantUsageRecord, at: string) => {
    await ctx.app.get(AssistantUsageRepository).record(entry);
    await ctx.db
      .update(schema.assistantTurnUsage)
      .set({ occurredAt: new Date(at) })
      .where(eq(schema.assistantTurnUsage.requestId, entry.requestId));
  };
  const read = (credential: string, organizationId: string, query: Record<string, string> = {}) =>
    ctx
      .http()
      .get(`/v1/console/organizations/${organizationId}/assistant-usage`)
      .query(query)
      .set('Authorization', `Bearer ${credential}`);

  it('sums turns by day in the given time zone, by user and by model, for the Owner', async () => {
    await recordAt(turn(), '2026-12-01T16:30:00Z'); // Dec 1 in UTC, Dec 1 23:30 in Ho Chi Minh
    await recordAt(turn({ partial: true, modelCalls: 2 }), '2026-12-01T17:30:00Z'); // Dec 2 in Ho Chi Minh
    await recordAt(
      turn({
        userId: developer,
        persona: 'BUSINESS_DEVELOPER',
        model: 'gpt-other',
        inputTokens: 500,
        outputTokens: 50,
      }),
      '2026-12-03T02:00:00Z',
    );
    await recordAt(turn({ organizationId: orgB }), '2026-12-02T02:00:00Z');
    await recordAt(turn(), '2026-11-01T02:00:00Z'); // before the range

    const res = await read('owner', orgA, {
      from: '2026-11-30T17:00:00Z',
      to: '2026-12-10T00:00:00Z',
      timeZone: 'Asia/Ho_Chi_Minh',
    }).expect(200);
    const summary = res.body as AssistantUsageSummary;
    expect(res.headers['cache-control']).toBe('no-store');
    expect(summary.timeZone).toBe('Asia/Ho_Chi_Minh');
    expect(summary.totals).toEqual({
      turns: 3,
      inputTokens: 700,
      outputTokens: 90,
      cacheReadTokens: 120,
      modelCalls: 4,
      partialTurns: 1,
    });
    expect(summary.byDay.map(({ date, turns }) => [date, turns])).toEqual([
      ['2026-12-01', 1],
      ['2026-12-02', 1],
      ['2026-12-03', 1],
    ]);
    expect(summary.byUser.map(({ user, inputTokens }) => [user.id, user.label, inputTokens])).toEqual([
      [developer, 'developer', 500],
      [owner, 'owner', 200],
    ]);
    expect(summary.byModel.map(({ model, turns }) => [model, turns])).toEqual([
      ['gpt-other', 1],
      ['gpt-test', 2],
    ]);

    const mine = (
      await read('owner', orgA, {
        from: '2026-11-30T17:00:00Z',
        to: '2026-12-10T00:00:00Z',
        userId: owner,
      }).expect(200)
    ).body as AssistantUsageSummary;
    expect(mine.totals.turns).toBe(2);
    expect(mine.byUser.map(({ user }) => user.id)).toEqual([owner]);
    // UTC by default: both of the owner's turns fall on Dec 1.
    expect(mine.byDay.map(({ date, turns }) => [date, turns])).toEqual([['2026-12-01', 2]]);
  });

  it('answers zeros for a range with no turns, over the last 30 days by default', async () => {
    const summary = (await read('owner', orgA).expect(200)).body as AssistantUsageSummary;
    expect(new Date(summary.to).getTime() - new Date(summary.from).getTime()).toBe(30 * 86_400_000);
    expect(summary.totals).toEqual({
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      modelCalls: 0,
      partialTurns: 0,
    });
    expect(summary).toMatchObject({ byDay: [], byUser: [], byModel: [] });
  });

  it('is Owner only, and refuses a bad query', async () => {
    await read('developer', orgA).expect(403);
    await read('owner', orgB).expect(403);
    await read('owner', orgA, { timeZone: 'Mars/Olympus' }).expect(400);
    await read('owner', orgA, { from: '2026-12-02T00:00:00Z', to: '2026-12-01T00:00:00Z' }).expect(400);
    await read('owner', orgA, { from: '2025-01-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }).expect(400);
    await read('owner', orgA, { userId: 'nope' }).expect(400);
    await read('owner', orgA, { limit: '5' }).expect(400);
  });

  it('records a turn once, and lets the tenant role neither change nor delete it', async () => {
    const entry = turn();
    const repository = ctx.app.get(AssistantUsageRepository);
    await repository.record(entry);
    await repository.record({ ...entry, inputTokens: 9999 });
    const rows = await ctx.db.select().from(schema.assistantTurnUsage);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requestId: entry.requestId, inputTokens: 100, toolCalls: 2 });

    // No update or delete policy: the tenant role either sees no row to change or is refused outright.
    await withTenant(ctx.db, orgA, (tx) => tx.update(schema.assistantTurnUsage).set({ inputTokens: 1 })).catch(
      () => undefined,
    );
    await withTenant(ctx.db, orgA, (tx) => tx.delete(schema.assistantTurnUsage)).catch(() => undefined);
    expect(await ctx.db.select().from(schema.assistantTurnUsage)).toMatchObject([{ inputTokens: 100 }]);
  });
});
