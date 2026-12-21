import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import { createTestApp } from '../support/app.js';
import {
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedProgram,
  setOwnership,
} from '../support/db.js';

/**
 * "Give to a member" (V3): the Owner gives one member a copy of a voucher from the console, with a
 * reason, under exactly the rules of the API grant. Plan: planning/2026-12-08_voucher.md, V3 as
 * `product` set it on 2026-12-09. The limit, permission and isolation cases were written from the plan
 * alone, without the code; the refusal codes are the API grant's, since the plan says "same rules".
 */
const ACTORS = ['owner', 'developer', 'stranger', 'outsider', 'outsiderDev'] as const;
type Actor = (typeof ACTORS)[number];
const DAY = 24 * 60 * 60 * 1000;

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let orgId: string;
let otherOrgId: string;
let ids: Record<Actor, string>;
let alice: string;
let bob: string;
let carol: string;
let foreign: string;
let writer: { authorization: string };
let otherWriter: { authorization: string };
let keys = 0;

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
const as = (actor: Actor) => ({ Authorization: `Bearer ${actor}` });
const nextKey = () => `give-${++keys}`;
const repo = () => ctx.app.get(RewardsRepository);

/** The console's give: one member, a reason and a key, as the voucher page sends it. */
const give = (actor: Actor | null, voucherId: string, body: Record<string, unknown>, org = orgId) => {
  const request = ctx.http().post(`/v1/console/organizations/${org}/vouchers/${voucherId}/give`);
  return (actor ? request.set(as(actor)) : request).send(body);
};
const body = (member: string, extra: Record<string, unknown> = {}) => ({
  organizationEndUserId: member,
  reason: 'Sorry for the late order',
  idempotencyKey: nextKey(),
  ...extra,
});

/** A published voucher of `org`, made with its API key as a merchant would. */
async function voucher(values: Record<string, unknown> = {}, auth = writer) {
  const { body: created } = await ctx
    .http()
    .post('/v1/rewards/vouchers')
    .set(auth)
    .send({ code: `C-${randomUUID().slice(0, 8)}`, title: 'Free coffee', discountType: 'FREE_ITEM', ...values })
    .expect(201);
  await repo().markVoucherPublished(created.id, `0xterms-${created.id}`);
  return created as { id: string; claimedCount: number };
}

const setVoucher = (id: string, values: Partial<typeof schema.vouchers.$inferInsert>) =>
  ctx.db.update(schema.vouchers).set(values).where(eq(schema.vouchers.id, id));
const claimedCount = async (id: string) =>
  (await ctx.db.query.vouchers.findFirst({ where: eq(schema.vouchers.id, id) }))!.claimedCount;
const copiesOf = (voucherId: string) =>
  ctx.db.select().from(schema.voucherOwnerships).where(eq(schema.voucherOwnerships.voucherId, voucherId));
const gives = () => ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'voucher.given'));

/** Sends a give that must be refused, and checks it left nothing behind. */
async function refused(
  status: number,
  actor: Actor | null,
  voucherId: string,
  payload: Record<string, unknown>,
  org = orgId,
) {
  const before = { copies: (await copiesOf(voucherId)).length, gives: (await gives()).length };
  const response = await give(actor, voucherId, payload, org).expect(status);
  expect((await copiesOf(voucherId)).length).toBe(before.copies);
  expect((await gives()).length).toBe(before.gives);
  return response;
}

beforeAll(async () => {
  ctx = await createTestApp(undefined, google);
});
afterAll(async () => {
  await ctx?.close();
});
beforeEach(async () => {
  await resetDb(ctx.db);
  ids = {} as Record<Actor, string>;
  for (const actor of ACTORS) {
    ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
  }
  orgId = (await seedOrganization(ctx.db)).id;
  otherOrgId = (await seedOrganization(ctx.db)).id;
  await seedProgram(ctx.db, orgId);
  await seedProgram(ctx.db, otherOrgId);
  await ctx.db.insert(schema.organizationMemberships).values([
    { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
    { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    { organizationId: orgId, systemUserId: ids.stranger, role: 'STAFF' },
    { organizationId: otherOrgId, systemUserId: ids.outsider, role: 'OWNER' },
    { organizationId: otherOrgId, systemUserId: ids.outsiderDev, role: 'BUSINESS_DEVELOPER' },
  ]);
  alice = (await seedMember(ctx.db, orgId)).memberId;
  bob = (await seedMember(ctx.db, orgId)).memberId;
  carol = (await seedMember(ctx.db, orgId)).memberId;
  foreign = (await seedMember(ctx.db, otherOrgId)).memberId;
  for (const member of [alice, bob, carol, foreign])
    await setOwnership(ctx.db, member, { confirmedBalance: 200, suiCreditAccountId: `0x${member.slice(0, 8)}` });
  writer = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read', 'write'] })).rawKey}` };
  otherWriter = {
    authorization: `Bearer ${(await seedCredential(ctx.db, otherOrgId, { scopes: ['read', 'write'] })).rawKey}`,
  };
  ctx.adapters.enoki.createSponsoredTransaction.mockImplementation(async () => ({
    bytes: 'sponsored-bytes',
    digest: `SPONSORED-${randomUUID()}`,
  }));
});

describe('the Owner gives a member a copy', () => {
  it('issues one free copy as a gift, keeps the reason on it and audits who gave it to whom by id', async () => {
    const coffee = await voucher({ pointsCost: 50, totalSupply: 10, perMemberLimit: 2 });
    const { body: given } = await give('owner', coffee.id, body(alice, { reason: '  Birthday treat  ' })).expect(201);

    expect(given).toMatchObject({ organizationEndUserId: alice, status: 'RESERVED' });
    expect(await claimedCount(coffee.id)).toBe(1);
    const [row] = await copiesOf(coffee.id);
    expect(row).toMatchObject({
      id: given.voucherOwnershipId,
      issuedVia: 'GRANT',
      loyaltyTransactionId: null,
      giveReason: 'Birthday treat',
    });
    // A gift spends nothing: no points were held.
    const [balance] = await ctx.db
      .select()
      .from(schema.creditOwnerships)
      .where(eq(schema.creditOwnerships.organizationCustomerId, alice));
    expect(Number(balance.confirmedBalance)).toBe(200);

    expect(await gives()).toEqual([
      expect.objectContaining({
        organizationId: orgId,
        actorType: 'USER',
        actorId: ids.owner,
        targetType: 'voucher',
        targetId: coffee.id,
        // Ids only: the audit log is permanent, the reason may need correcting.
        changes: { voucherOwnershipId: given.voucherOwnershipId, organizationEndUserId: alice },
      }),
    ]);

    // On the voucher's copies, a gift waiting for the chain.
    const { body: page } = await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/vouchers/${coffee.id}/copies`)
      .set(as('owner'))
      .expect(200);
    expect(page.items).toEqual([
      expect.objectContaining({
        id: given.voucherOwnershipId,
        issuedVia: 'GRANT',
        status: 'RESERVED',
        pointsPaid: 0,
        reason: 'Birthday treat',
      }),
    ]);

    // And in its evidence, for the Owner and the Business Developer alike.
    for (const actor of ['owner', 'developer'] as const) {
      const { body: evidence } = await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/members/${alice}/vouchers/${given.voucherOwnershipId}/ledger`)
        .set(as(actor))
        .expect(200);
      expect(evidence.reason).toBe('Birthday treat');
    }

    // The reason never goes to the chain: the grant command carries ids only.
    const commands = await ctx.db.select().from(schema.operations).where(eq(schema.operations.tenantId, orgId));
    expect(JSON.stringify(commands.map((command) => command.payload))).not.toContain('Birthday');
  });

  it('keeps the reason up to 500 characters, trimmed', async () => {
    const coffee = await voucher();
    const reason = 'x'.repeat(500);
    await give('owner', coffee.id, body(alice, { reason: `  ${reason}  ` })).expect(201);
    await give('owner', coffee.id, body(bob, { reason: 'y' })).expect(201);
    const reasons = (await copiesOf(coffee.id)).map((row) => row.giveReason).sort();
    expect(reasons).toEqual([reason, 'y']);
  });
});

describe('who may give', () => {
  it('is the Owner only: a Business Developer, staff and a signed-out caller are refused, before the body is read', async () => {
    const coffee = await voucher();
    await refused(403, 'developer', coffee.id, body(alice));
    await refused(403, 'developer', coffee.id, { reason: '   ' });
    await refused(403, 'stranger', coffee.id, body(alice));
    await refused(401, null, coffee.id, body(alice));
  });

  it("is never another business's Owner: their own path hides our voucher, ours refuses them", async () => {
    const coffee = await voucher();
    const random = randomUUID();
    const missing = await refused(404, 'outsider', random, body(foreign), otherOrgId);
    const ours = await refused(404, 'outsider', coffee.id, body(foreign), otherOrgId);
    // The same answer as for an id that never existed, up to the id they sent.
    expect(ours.body.message.replace(coffee.id, '<id>')).toBe(missing.body.message.replace(random, '<id>'));
    // Their Business Developer is refused for the role, in their own business, before anything else.
    await refused(403, 'outsiderDev', coffee.id, body(foreign), otherOrgId);
    await refused(403, 'outsider', coffee.id, body(alice));
  });

  it("refuses another business's member exactly as an unknown member, and lets nothing leak", async () => {
    const coffee = await voucher();
    const unknown = await refused(400, 'owner', coffee.id, body(randomUUID()));
    const theirs = await refused(400, 'owner', coffee.id, body(foreign));
    expect(theirs.body.message).toBe(unknown.body.message);
  });

  it('refuses a member who is no longer active, as the API grant does', async () => {
    const coffee = await voucher();
    await ctx.db
      .update(schema.organizationCustomers)
      .set({ status: 'INACTIVE' })
      .where(eq(schema.organizationCustomers.id, carol));
    await refused(403, 'owner', coffee.id, body(carol));
  });

  it('keeps each business’s keys apart: the same key works in both', async () => {
    const ours = await voucher();
    const theirs = await voucher({}, otherWriter);
    await give('owner', ours.id, body(alice, { idempotencyKey: 'same-key' })).expect(201);
    await give('outsider', theirs.id, body(foreign, { idempotencyKey: 'same-key' }), otherOrgId).expect(201);
  });

  it('shows the entry to the Owner and, since role gaps, to a Business Developer', async () => {
    const coffee = await voucher();
    await give('owner', coffee.id, body(alice)).expect(201);
    const log = (actor: Actor) =>
      ctx.http().get(`/v1/console/organizations/${orgId}/audit-log`).query({ targetType: 'voucher' }).set(as(actor));
    const { body: owners } = await log('owner').expect(200);
    expect(owners.items.map((item: { action: string }) => item.action)).toContain('voucher.given');
    // Role gaps (Hiếu 2026-12-21): a Business Developer reads the full audit log too.
    const { body: developers } = await log('developer').expect(200);
    expect(developers.items.map((item: { action: string }) => item.action)).toContain('voucher.given');
  });
});

describe('what the body must hold', () => {
  it.each([
    ['an empty reason', { reason: '' }],
    ['no reason', { reason: undefined }],
    ['a reason of spaces', { reason: '     ' }],
    ['a reason over 500 characters', { reason: 'x'.repeat(501) }],
    ['a reason that is not text', { reason: 42 }],
    ['no key', { idempotencyKey: undefined }],
    ['a key with spaces', { idempotencyKey: 'not a key' }],
    ['several members', { organizationEndUserId: [randomUUID(), randomUUID()] }],
    ['no member', { organizationEndUserId: undefined }],
    ['anything else', { memberIds: [] }],
  ])('refuses %s with a 400', async (_name, extra) => {
    const coffee = await voucher();
    await refused(400, 'owner', coffee.id, body(alice, extra));
  });
});

describe('the API grant’s rules hold', () => {
  it.each([
    ['paused', { status: 'PAUSED' as const }],
    ['not yet open for claims', { startsAt: new Date(Date.now() + DAY) }],
    ['closing within 24 hours', { expiresAt: new Date(Date.now() + DAY - 60_000) }],
    ['out of stock', { totalSupply: 0 }],
  ])('refuses a voucher that is %s', async (_name, values) => {
    const coffee = await voucher();
    await setVoucher(coffee.id, values);
    await refused(400, 'owner', coffee.id, body(alice));
  });

  it('refuses a voucher whose terms are not on the ledger yet', async () => {
    const { body: draft } = await ctx
      .http()
      .post('/v1/rewards/vouchers')
      .set(writer)
      .send({ code: `D-${randomUUID().slice(0, 8)}`, title: 'Draft', discountType: 'FREE_ITEM' })
      .expect(201);
    await refused(400, 'owner', draft.id, body(alice));
  });

  it('gives a voucher closing just over 24 hours from now', async () => {
    const coffee = await voucher();
    await setVoucher(coffee.id, { expiresAt: new Date(Date.now() + DAY + 60 * 60_000) });
    await give('owner', coffee.id, body(alice)).expect(201);
  });

  it('gives the last unit of stock, then refuses the next', async () => {
    const coffee = await voucher({ totalSupply: 1 });
    await give('owner', coffee.id, body(alice)).expect(201);
    expect(await claimedCount(coffee.id)).toBe(1);
    await refused(400, 'owner', coffee.id, body(bob));
  });

  it('counts toward the per-member limit, together with the API grant', async () => {
    const coffee = await voucher({ perMemberLimit: 2 });
    await ctx
      .http()
      .post(`/v1/rewards/vouchers/${coffee.id}/grant`)
      .set(writer)
      .send({ organizationEndUserId: alice, idempotencyKey: nextKey() })
      .expect(201);
    await give('owner', coffee.id, body(alice)).expect(201);
    await refused(409, 'owner', coffee.id, body(alice));
    await ctx
      .http()
      .post(`/v1/rewards/vouchers/${coffee.id}/grant`)
      .set(writer)
      .send({ organizationEndUserId: alice, idempotencyKey: nextKey() })
      .expect(409);
    expect(await claimedCount(coffee.id)).toBe(2);
  });

  it('gives the last unit once when two gives race for it', async () => {
    const coffee = await voucher({ totalSupply: 1 });
    const results = await Promise.all([give('owner', coffee.id, body(alice)), give('owner', coffee.id, body(bob))]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 400]);
    expect(await copiesOf(coffee.id)).toHaveLength(1);
    expect(await claimedCount(coffee.id)).toBe(1);
    expect(await gives()).toHaveLength(1);
  });

  it('gives a member their last slot once when two gives race for it', async () => {
    const coffee = await voucher({ perMemberLimit: 2 });
    await give('owner', coffee.id, body(alice)).expect(201);
    const results = await Promise.all([give('owner', coffee.id, body(alice)), give('owner', coffee.id, body(alice))]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(await copiesOf(coffee.id)).toHaveLength(2);
  });
});

describe('a retried give', () => {
  it('returns the same copy for the same key, takes stock once and records once', async () => {
    const coffee = await voucher({ totalSupply: 5 });
    const payload = body(alice);
    const first = await give('owner', coffee.id, payload).expect(201);
    const again = await give('owner', coffee.id, payload).expect(201);
    expect(again.body.voucherOwnershipId).toBe(first.body.voucherOwnershipId);
    expect(await copiesOf(coffee.id)).toHaveLength(1);
    expect(await claimedCount(coffee.id)).toBe(1);
    expect(await gives()).toHaveLength(1);
  });

  it('gives one copy when the same key is sent twice at once', async () => {
    const coffee = await voucher();
    const payload = body(alice);
    const results = await Promise.all([give('owner', coffee.id, payload), give('owner', coffee.id, payload)]);
    const given = results.filter((result) => result.status === 201).map((result) => result.body.voucherOwnershipId);
    expect(new Set(given).size).toBe(1);
    expect(await copiesOf(coffee.id)).toHaveLength(1);
    expect(await gives()).toHaveLength(1);
  });

  it('refuses a key already used for another member or another voucher', async () => {
    const coffee = await voucher();
    const tea = await voucher();
    const payload = body(alice);
    await give('owner', coffee.id, payload).expect(201);
    await refused(409, 'owner', coffee.id, { ...payload, organizationEndUserId: bob });
    await refused(409, 'owner', tea.id, payload);
    const [only] = await copiesOf(coffee.id);
    expect(only.organizationCustomerId).toBe(alice);
  });

  it('refuses the same key with another reason, and keeps the first reason', async () => {
    const coffee = await voucher();
    const payload = body(alice, { reason: 'Birthday' });
    await give('owner', coffee.id, payload).expect(201);
    await refused(409, 'owner', coffee.id, { ...payload, reason: 'Late order' });
    const [only] = await copiesOf(coffee.id);
    expect(only.giveReason).toBe('Birthday');
    expect(await gives()).toHaveLength(1);
  });

  it("never hands an API grant's copy to a give that reuses its key, nor the other way round", async () => {
    const coffee = await voucher({ perMemberLimit: 5 });
    const grantKey = nextKey();
    await ctx
      .http()
      .post(`/v1/rewards/vouchers/${coffee.id}/grant`)
      .set(writer)
      .send({ organizationEndUserId: alice, idempotencyKey: grantKey })
      .expect(201);
    await refused(409, 'owner', coffee.id, body(alice, { idempotencyKey: grantKey }));

    const payload = body(alice);
    await give('owner', coffee.id, payload).expect(201);
    await ctx
      .http()
      .post(`/v1/rewards/vouchers/${coffee.id}/grant`)
      .set(writer)
      .send({ organizationEndUserId: alice, idempotencyKey: payload.idempotencyKey })
      .expect(409);

    expect(await copiesOf(coffee.id)).toHaveLength(2);
    expect(await gives()).toHaveLength(1);
  });

  it('lets a refused give be retried with its key once the voucher can be given', async () => {
    const coffee = await voucher();
    await setVoucher(coffee.id, { status: 'PAUSED' });
    const payload = body(alice);
    await refused(400, 'owner', coffee.id, payload);
    await setVoucher(coffee.id, { status: 'ACTIVE' });
    await give('owner', coffee.id, payload).expect(201);
    expect(await copiesOf(coffee.id)).toHaveLength(1);
  });
});

describe('a give stays in its business', () => {
  it("leaves another business's copies and audit log as they were", async () => {
    const coffee = await voucher();
    await give('owner', coffee.id, body(alice)).expect(201);
    await ctx
      .http()
      .get(`/v1/console/organizations/${otherOrgId}/vouchers/${coffee.id}/copies`)
      .set(as('outsider'))
      .expect(404);
    const theirs = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, otherOrgId), eq(schema.auditLog.action, 'voucher.given')));
    expect(theirs).toEqual([]);
  });
});
