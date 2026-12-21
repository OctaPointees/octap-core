import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { TraceService } from '#domain/developer/trace.service.js';
import {
  ConsoleAccessError,
  type ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';
import type { LedgerRecordsRepository } from '#infra/db/repositories/ledger-records.repository.js';
import type {
  TraceAuditRow,
  TraceCallRow,
  TracePeriodRow,
  TraceRepository,
  TraceTransactionRow,
  TraceVoucherCopyRow,
} from '#infra/db/repositories/trace.repository.js';
import { stub } from '../../../helpers/stub.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '44444444-4444-4444-8444-444444444444';
const TX = '22222222-2222-4222-8222-222222222222';
const COPY = '33333333-3333-4333-8333-333333333333';
const REQ = '55555555-5555-4555-8555-555555555555';
const AT = new Date('2026-12-09T03:00:00Z');
const DAY = 86_400_000;

const earn: TraceTransactionRow = {
  id: TX,
  organizationEndUserId: 'm-1',
  transactionType: 'EARN',
  pointsAmount: 1_200,
  status: 'CONFIRMED',
  receiptReference: 'A-1029',
  createdAt: AT,
  updatedAt: AT,
  digest: 'D1',
  confirmedAt: AT,
  failureCode: null,
  mirror: null,
  command: null,
};

const copyRow = (overrides: Partial<TraceVoucherCopyRow> = {}): TraceVoucherCopyRow => ({
  id: COPY,
  voucherId: 'v-1',
  voucherTitle: 'Free latte',
  serialCode: 'LATTE-1',
  status: 'AVAILABLE',
  organizationEndUserId: 'm-1',
  claimedAt: AT,
  claimTransactionId: null,
  refundTransactionId: null,
  ...overrides,
});

const audit = (overrides: Partial<TraceAuditRow> = {}): TraceAuditRow => ({
  action: 'credits.earned',
  transactionId: TX,
  copyId: null,
  actorType: 'CREDENTIAL',
  actorId: 'key-1',
  requestId: REQ,
  occurredAt: new Date(),
  ...overrides,
});
const onCopy = (action: string, overrides: Partial<TraceAuditRow> = {}) =>
  audit({ action, transactionId: null, copyId: COPY, ...overrides });

const call: TraceCallRow = {
  requestId: REQ,
  method: 'POST',
  path: '/v1/credits/earn',
  statusCode: 201,
  latencyMs: 90,
  credentialId: 'key-1',
  credentialName: 'Till',
  credentialKeyPrefix: 'octap_live_ab',
  createdAt: AT,
};

const none = async () => [];

/** The evidence period of AT's UTC day, sealed with its vouchers (v2). */
const day: TracePeriodRow = {
  id: 'period-1',
  periodStart: new Date('2026-12-09T00:00:00Z'),
  periodEnd: new Date('2026-12-10T00:00:00Z'),
  status: 'SEALED',
  voucherHash: 'ab'.repeat(32),
};
/** The same day, sealed before vouchers were (v1). */
const dayV1: TracePeriodRow = { ...day, voucherHash: null };

function service(
  repo: Partial<Record<keyof TraceRepository, unknown>>,
  options: { denied?: boolean; ledger?: unknown } = {},
) {
  const withAccess = vi.fn(async () => {
    if (options.denied) throw new ConsoleAccessError();
  });
  return new TraceService(
    stub<ConsoleOrganizationsRepository>({ withAccess }),
    stub<TraceRepository>({
      subjectsOfRequest: none,
      subjectsOfTransactionId: none,
      subjectsOfVoucherCopyId: none,
      subjectsOfSerial: none,
      subjectsOfDigest: none,
      subjectsOfOrderReference: none,
      audits: none,
      calls: none,
      credentials: none,
      mcpCalls: none,
      users: none,
      periods: none,
      deliveries: none,
      ...repo,
    }),
    stub<LedgerRecordsRepository>({ voucherOwnership: async () => options.ledger ?? null }),
  );
}

describe('TraceService', () => {
  it('takes only a key, trimmed, at most 200 characters', async () => {
    const trace = service({});
    await expect(trace.trace(USER, ORG, {})).rejects.toBeInstanceOf(BadRequestException);
    await expect(trace.trace(USER, ORG, { key: 5 })).rejects.toBeInstanceOf(BadRequestException);
    await expect(trace.trace(USER, ORG, { key: '  ' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(trace.trace(USER, ORG, { key: 'x'.repeat(201) })).rejects.toBeInstanceOf(BadRequestException);
    await expect(trace.trace(USER, ORG, { key: 'A-1', limit: '5' })).rejects.toBeInstanceOf(BadRequestException);
    expect(await trace.trace(USER, ORG, { key: '  A-1  ' })).toEqual({ status: 'NOT_FOUND', key: 'A-1' });
  });

  it('maps a refused member to 403 and passes other errors through', async () => {
    await expect(service({}, { denied: true }).trace(USER, ORG, { key: 'A-1' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    const broken = new TraceService(
      stub<ConsoleOrganizationsRepository>({
        withAccess: async () => {
          throw new Error('db down');
        },
      }),
      stub<TraceRepository>({}),
      stub<LedgerRecordsRepository>({}),
    );
    await expect(broken.trace(USER, ORG, { key: 'A-1' })).rejects.toThrow('db down');
  });

  it('tries a UUID as a request, a transaction, a voucher copy, then an order; anything else as a serial, a digest, then an order', async () => {
    const order: string[] = [];
    const record = (name: string) => async () => {
      order.push(name);
      return [];
    };
    const trace = service({
      subjectsOfRequest: record('request'),
      subjectsOfTransactionId: record('transaction'),
      subjectsOfVoucherCopyId: record('copy'),
      subjectsOfSerial: record('serial'),
      subjectsOfDigest: record('digest'),
      subjectsOfOrderReference: record('order'),
    });
    await trace.trace(USER, ORG, { key: TX });
    await trace.trace(USER, ORG, { key: 'A-1029' });
    expect(order).toEqual(['request', 'transaction', 'copy', 'order', 'serial', 'digest', 'order']);
  });

  it("finds a store's UUID order number as an order reference when no id matches it", async () => {
    const result = await service({
      subjectsOfOrderReference: async () => [{ type: 'transaction', id: TX }],
      transaction: async () => earn,
    }).trace(USER, ORG, { key: TX });
    expect(result).toMatchObject({ status: 'FOUND', matchedAs: 'orderReference' });
  });

  it('lists several matches to choose from, each with a summary, and drops one that is gone', async () => {
    const result = await service({
      subjectsOfOrderReference: async () => [
        { type: 'transaction', id: TX },
        { type: 'voucherCopy', id: COPY, voucherId: 'v-1' },
        { type: 'transaction', id: 'gone' },
      ],
      transaction: async (_org: string, id: string) => (id === TX ? earn : null),
      voucherCopy: async () => copyRow(),
    }).trace(USER, ORG, { key: 'A-1029' });
    expect(result).toEqual({
      status: 'CHOOSE',
      key: 'A-1029',
      matchedAs: 'orderReference',
      choices: [
        { subject: { type: 'transaction', id: TX }, at: AT.toISOString(), summary: 'Earn of 1,200 points' },
        {
          subject: { type: 'voucherCopy', id: COPY, voucherId: 'v-1' },
          at: AT.toISOString(),
          summary: 'Free latte · LATTE-1',
        },
      ],
    });
  });

  it('answers NOT_FOUND when the one match is gone by the time it is read', async () => {
    const gone = service({
      subjectsOfTransactionId: async () => [{ type: 'transaction', id: TX }],
      transaction: async () => null,
    });
    expect(await gone.trace(USER, ORG, { key: TX })).toEqual({ status: 'NOT_FOUND', key: TX });
    const goneCopy = service({
      subjectsOfVoucherCopyId: async () => [{ type: 'voucherCopy', id: COPY, voucherId: 'v-1' }],
      voucherCopy: async () => null,
    });
    expect(await goneCopy.trace(USER, ORG, { key: COPY })).toEqual({ status: 'NOT_FOUND', key: COPY });
  });

  it('follows a transaction to its call, its record and the deliveries of every event about it', async () => {
    const deliveries = vi.fn(async () => [
      {
        id: 'd-1',
        endpointId: 'ep-1',
        eventType: 'credits.earned',
        status: 'DELIVERED' as const,
        attemptCount: 1,
        lastResponseStatus: 200,
        createdAt: AT,
      },
    ]);
    const result = await service({
      subjectsOfTransactionId: async () => [{ type: 'transaction', id: TX }],
      transaction: async () => earn,
      audits: async () => [audit()],
      calls: async () => [call],
      deliveries,
    }).trace(USER, ORG, { key: TX });
    // Found by what the events are about, not by an audit row: a worker's event leaves none.
    expect(deliveries).toHaveBeenCalledWith(ORG, { transactionIds: [TX], copyIds: [] });
    expect(result).toMatchObject({
      status: 'FOUND',
      matchedAs: 'transactionId',
      trace: {
        transaction: { id: TX, receiptReference: 'A-1029', createdAt: AT.toISOString() },
        voucherCopy: null,
        ledger: [
          {
            step: 'earn',
            record: { status: 'CONFIRMED', digest: 'D1', confirmedAt: AT.toISOString() },
            request: { requestId: REQ, credential: { id: 'key-1', name: 'Till', keyPrefix: 'octap_live_ab' } },
            requestAbsent: null,
          },
        ],
        deliveries: [{ id: 'd-1', createdAt: AT.toISOString() }],
        deliveriesAbsent: null,
      },
    });
  });

  it('says why a write has no call, from who made it and when', async () => {
    const reason = async (rows: TraceAuditRow[], tx: Partial<TraceTransactionRow> = {}) => {
      const result = await service({
        subjectsOfTransactionId: async () => [{ type: 'transaction', id: TX }],
        transaction: async () => ({ ...earn, ...tx }),
        audits: async () => rows,
      }).trace(USER, ORG, { key: TX });
      if (result.status !== 'FOUND') throw new Error('not found');
      return result.trace;
    };
    expect((await reason([])).ledger[0].requestAbsent).toBe('NOT_LOGGED');
    expect((await reason([audit({ actorType: 'USER' })])).ledger[0].requestAbsent).toBe('CONSOLE');
    expect((await reason([audit({ actorType: 'MEMBER' })])).ledger[0].requestAbsent).toBe('PORTAL');
    expect((await reason([audit({ actorType: 'SYSTEM', requestId: null })])).ledger[0].requestAbsent).toBe('WORKER');
    expect((await reason([audit({ occurredAt: new Date(Date.now() - 40 * DAY) })])).ledger[0].requestAbsent).toBe(
      'EXPIRED',
    );
    expect((await reason([audit()])).ledger[0].requestAbsent).toBe('NOT_LOGGED');
    expect((await reason([audit({ requestId: null })])).ledger[0].requestAbsent).toBe('NOT_LOGGED');
    // Nothing delivered: no endpoint took its events.
    const quiet = await reason([audit()]);
    expect(quiet.deliveries).toEqual([]);
    expect(quiet.deliveriesAbsent).toBe('NO_ENDPOINT');
    // An unconfirmed earn, and a reversal waiting on its mirror.
    expect((await reason([], { digest: null, confirmedAt: null, status: 'PENDING' })).ledger[0].record).toEqual({
      status: 'PENDING',
      digest: null,
      confirmedAt: null,
      // No command found: OctaP can't say what it waits for.
      waiting: null,
    });
    // A reserved redemption the customer hasn't confirmed says so, and until when.
    const reservedAt = new Date('2026-12-20T11:36:57Z');
    const unconfirmed = await reason([], {
      transactionType: 'REDEEM',
      status: 'PENDING',
      digest: null,
      confirmedAt: null,
      command: {
        status: 'PENDING',
        suiTxDigest: null,
        updatedAt: reservedAt,
        createdAt: reservedAt,
        commandType: 'CREDIT_POS_REDEEM_RESERVE',
      },
    });
    expect(unconfirmed.ledger[0].record?.waiting).toEqual({
      reason: 'CUSTOMER',
      since: reservedAt.toISOString(),
      confirmBy: '2026-12-20T11:46:57.000Z',
      releasableFrom: '2026-12-20T12:06:57.000Z',
    });
    // Once its hold ran out, it says why it failed.
    const released = await reason([], {
      transactionType: 'REDEEM',
      status: 'FAILED',
      failureCode: 'NOT_SIGNED',
      digest: null,
      confirmedAt: null,
    });
    expect(released.ledger[0]).toMatchObject({ record: { status: 'FAILED' }, failureCode: 'NOT_SIGNED' });
    const reversal = await reason([], {
      transactionType: 'REVERSAL',
      digest: null,
      confirmedAt: null,
      mirror: { status: 'PENDING', suiTxDigest: 'M1', updatedAt: AT },
    });
    expect(reversal.ledger[0]).toMatchObject({ step: 'reversal', record: { status: 'PENDING', digest: 'M1' } });
  });

  it('names who did a console write, and the AI app and tool of one made over MCP', async () => {
    const mcpCalls = vi.fn<(org: string, ids: string[]) => Promise<unknown[]>>(async () => [
      { requestId: REQ, tool: 'grant_voucher', clientName: 'Claude Code' },
    ]);
    const users = vi.fn<(org: string, ids: string[]) => Promise<unknown[]>>(async () => [{ id: USER, label: 'Minh' }]);
    const writeOf = async (rows: TraceAuditRow[], repo: Partial<Record<keyof TraceRepository, unknown>> = {}) => {
      const result = await service({
        subjectsOfTransactionId: async () => [{ type: 'transaction', id: TX }],
        transaction: async () => earn,
        audits: async () => rows,
        users,
        ...repo,
      }).trace(USER, ORG, { key: TX });
      if (result.status !== 'FOUND') throw new Error('not found');
      return result.trace.ledger[0];
    };

    // A click in the console: by whom.
    const clicked = await writeOf([audit({ actorType: 'USER', actorId: USER })]);
    expect(clicked).toMatchObject({
      request: null,
      requestAbsent: 'CONSOLE',
      actor: { id: USER, label: 'Minh' },
      via: null,
    });
    expect(users).toHaveBeenCalledWith(ORG, [USER]);

    // A tool call: the request holds an mcp.tool_call_made row.
    const viaMcp = await writeOf([audit({ actorType: 'USER', actorId: USER })], { mcpCalls });
    expect(viaMcp).toMatchObject({
      request: null,
      requestAbsent: 'MCP',
      actor: null,
      via: { clientName: 'Claude Code', tool: 'grant_voucher', user: { id: USER, label: 'Minh' } },
    });
    expect(mcpCalls).toHaveBeenCalledWith(ORG, [REQ]);

    // A console write with no request id (written outside a request) is the console's.
    expect(await writeOf([audit({ actorType: 'USER', actorId: USER, requestId: null })], { mcpCalls })).toMatchObject({
      requestAbsent: 'CONSOLE',
      actor: { id: USER, label: 'Minh' },
    });

    // A user removed since: still the id, no name.
    const removed = await writeOf([audit({ actorType: 'USER', actorId: USER })], { users: none, mcpCalls });
    expect(removed.via).toEqual({ clientName: 'Claude Code', tool: 'grant_voucher', user: { id: USER, label: null } });

    // Only a user's writes are looked up: a key's call, a member's, OctaP's own have neither.
    mcpCalls.mockClear();
    users.mockClear();
    for (const row of [audit(), audit({ actorType: 'MEMBER', actorId: 'm-1' }), audit({ actorType: 'SYSTEM' })])
      expect(await writeOf([row], { mcpCalls })).toMatchObject({ actor: null, via: null });
    for (const lookup of [mcpCalls, users]) expect(lookup.mock.calls.every(([, ids]) => ids.length === 0)).toBe(true);
  });

  it('still names the key and the request of a call past the request log, without its HTTP details', async () => {
    const credentials = vi.fn(async () => [{ id: 'key-1', name: 'Till', keyPrefix: 'octap_live_ab' }]);
    const old = new Date(Date.now() - 40 * DAY);
    const result = await service({
      subjectsOfTransactionId: async () => [{ type: 'transaction', id: TX }],
      transaction: async () => earn,
      audits: async () => [audit({ occurredAt: old })],
      credentials,
    }).trace(USER, ORG, { key: TX });
    if (result.status !== 'FOUND') throw new Error('not found');
    expect(credentials).toHaveBeenCalledWith(ORG, ['key-1']);
    expect(result.trace.ledger[0]).toEqual({
      step: 'earn',
      timeline: [expect.objectContaining({ kind: 'ACCEPTED' }), { kind: 'CONFIRMED', at: AT.toISOString() }],
      record: { status: 'CONFIRMED', digest: 'D1', confirmedAt: AT.toISOString() },
      failureCode: null,
      request: null,
      requestAbsent: 'EXPIRED',
      expiredRequest: {
        requestId: REQ,
        credential: { id: 'key-1', name: 'Till', keyPrefix: 'octap_live_ab' },
        occurredAt: old.toISOString(),
      },
      actor: null,
      via: null,
      sealedIn: null,
      sealedAbsent: 'NOT_SEALED_YET',
    });

    // A call still in the log, or one no key made, has none.
    const logged = await service({
      subjectsOfTransactionId: async () => [{ type: 'transaction', id: TX }],
      transaction: async () => earn,
      audits: async () => [audit()],
      calls: async () => [call],
      credentials,
    }).trace(USER, ORG, { key: TX });
    if (logged.status !== 'FOUND') throw new Error('not found');
    expect(logged.trace.ledger[0].expiredRequest).toBeNull();
    const console = await service({
      subjectsOfTransactionId: async () => [{ type: 'transaction', id: TX }],
      transaction: async () => earn,
      audits: async () => [audit({ actorType: 'USER', actorId: USER, occurredAt: old })],
      credentials,
    }).trace(USER, ORG, { key: TX });
    if (console.status !== 'FOUND') throw new Error('not found');
    expect(console.trace.ledger[0]).toMatchObject({ requestAbsent: 'CONSOLE', expiredRequest: null });
  });

  it('names the sealed day a confirmed points write belongs to, by its confirmation time', async () => {
    const sealedIn = async (row: TraceTransactionRow, periods: TracePeriodRow[]) => {
      const lookup = vi.fn(async () => periods);
      const result = await service({
        subjectsOfTransactionId: async () => [{ type: 'transaction', id: TX }],
        transaction: async () => row,
        periods: lookup,
      }).trace(USER, ORG, { key: TX });
      if (result.status !== 'FOUND') throw new Error('not found');
      const { sealedIn, sealedAbsent } = result.trace.ledger[0];
      return { sealedIn, sealedAbsent, lookup };
    };

    const sealed = await sealedIn({ ...earn, createdAt: new Date(AT.getTime() - DAY) }, [day]);
    // By the chain's confirmation, not when the transaction was created the day before.
    expect(sealed.lookup).toHaveBeenCalledWith(ORG, AT, AT);
    expect(sealed).toMatchObject({
      sealedIn: {
        periodId: 'period-1',
        periodStart: '2026-12-09T00:00:00.000Z',
        periodEnd: '2026-12-10T00:00:00.000Z',
        status: 'SEALED',
      },
      sealedAbsent: null,
    });
    expect((await sealedIn(earn, [{ ...day, status: 'SEALING' }])).sealedIn?.status).toBe('SEALING');

    // A period covers [start, end): one ending at the confirmation is the day before.
    const atMidnight = { ...earn, confirmedAt: day.periodEnd };
    expect(await sealedIn(atMidnight, [day])).toMatchObject({ sealedIn: null, sealedAbsent: 'NOT_SEALED_YET' });
    expect(
      (
        await sealedIn(atMidnight, [
          day,
          { ...day, id: 'period-2', periodStart: day.periodEnd, periodEnd: new Date(day.periodEnd.getTime() + DAY) },
        ])
      ).sealedIn?.periodId,
    ).toBe('period-2');

    // Nothing to look up for a write that is not confirmed or has no chain transaction of its own.
    const pending = await sealedIn({ ...earn, status: 'PENDING', digest: null, confirmedAt: null }, [day]);
    expect(pending).toMatchObject({ sealedIn: null, sealedAbsent: 'NOT_CONFIRMED' });
    expect(pending.lookup).not.toHaveBeenCalled();
    const expiry = await sealedIn({ ...earn, transactionType: 'EXPIRY', digest: null, confirmedAt: null }, [day]);
    expect(expiry).toMatchObject({ sealedIn: null, sealedAbsent: 'NOT_IN_LEDGER' });
    // Confirmed but never on the chain: a 0-point earn, and a reversal of what never landed (no mirror).
    const noPoints = await sealedIn({ ...earn, pointsAmount: 0, digest: null, confirmedAt: null }, [day]);
    expect(noPoints).toMatchObject({ sealedIn: null, sealedAbsent: 'NOT_IN_LEDGER' });
    expect(noPoints.lookup).not.toHaveBeenCalled();
    expect(
      await sealedIn({ ...earn, transactionType: 'REVERSAL', digest: null, confirmedAt: null, mirror: null }, [day]),
    ).toMatchObject({ sealedIn: null, sealedAbsent: 'NOT_IN_LEDGER' });

    // A reversal mirrored on the chain: sealed by the chain transaction linked once its mirror lands.
    const mirror = { status: 'SUBMITTED', suiTxDigest: 'M1', updatedAt: AT, confirmedAt: AT };
    const landed = await sealedIn({ ...earn, transactionType: 'REVERSAL', mirror }, [dayV1]);
    expect(landed).toMatchObject({ sealedIn: { periodId: 'period-1' }, sealedAbsent: null });
    const queued = await sealedIn(
      {
        ...earn,
        transactionType: 'REVERSAL',
        digest: null,
        confirmedAt: null,
        mirror: { ...mirror, status: 'PENDING', confirmedAt: null },
      },
      [day],
    );
    expect(queued).toMatchObject({ sealedIn: null, sealedAbsent: 'NOT_CONFIRMED' });
    expect(queued.lookup).not.toHaveBeenCalled();
    // A transaction with its own chain transaction is in a day sealed as v1 too.
    expect((await sealedIn(earn, [dayV1])).sealedIn?.periodId).toBe('period-1');
  });

  it("follows a paid voucher copy's claim, use and refund, each to its own call", async () => {
    const useCall = { ...call, requestId: 'req-use', path: '/v1/vouchers/redeem' };
    const deliveries = vi.fn(none);
    const result = await service(
      {
        subjectsOfSerial: async () => [{ type: 'voucherCopy', id: COPY, voucherId: 'v-1' }],
        voucherCopy: async () =>
          copyRow({ claimTransactionId: 'claim-tx', refundTransactionId: 'refund-tx', status: 'CANCELLED' }),
        audits: async () => [
          onCopy('voucher.claim.accepted'),
          // A use whose attempt was replaced, then the one that went through.
          onCopy('voucher.use.accepted', { requestId: 'req-old' }),
          onCopy('voucher.use.accepted', { requestId: 'req-use' }),
          audit({ action: 'credits.reversed', transactionId: 'refund-tx', actorType: 'USER' }),
        ],
        calls: async () => [call, useCall],
        periods: async () => [day],
        deliveries,
      },
      {
        ledger: {
          claim: { transactionType: 'REDEEM', status: 'CONFIRMED', digest: 'C1', confirmedAt: AT },
          grant: null,
          use: { status: 'SUBMITTED', suiTxDigest: 'U1', updatedAt: AT, confirmedAt: AT },
          refund: {
            transactionType: 'REVERSAL',
            status: 'CONFIRMED',
            digest: null,
            confirmedAt: null,
            mirror: { status: 'FAILED', suiTxDigest: null, updatedAt: AT },
          },
        },
      },
    ).trace(USER, ORG, { key: 'LATTE-1' });
    if (result.status !== 'FOUND') throw new Error('not found');
    expect(result.matchedAs).toBe('serial');
    expect(result.trace.transaction).toBeNull();
    expect(result.trace.voucherCopy).toMatchObject({ id: COPY, voucherTitle: 'Free latte', status: 'CANCELLED' });
    expect(
      result.trace.ledger.map((write) => [
        write.step,
        write.record?.status,
        write.request?.requestId ?? write.requestAbsent,
      ]),
    ).toEqual([
      ['claim', 'CONFIRMED', REQ],
      ['use', 'CONFIRMED', 'req-use'],
      ['refund', 'FAILED', 'CONSOLE'],
    ]);
    expect(deliveries).toHaveBeenCalledWith(ORG, { transactionIds: ['claim-tx', 'refund-tx'], copyIds: [COPY] });
    // The claim and the use are both in a v2 day; the refund never reached the chain.
    expect(result.trace.ledger.map((write) => write.sealedIn?.periodId ?? write.sealedAbsent)).toEqual([
      'period-1',
      'period-1',
      'NOT_CONFIRMED',
    ]);
  });

  it("finds a voucher command's sealed day by its first confirmation, in a day sealed with vouchers only", async () => {
    const grantOf = async (grant: object, periods: TracePeriodRow[]) => {
      const result = await service(
        {
          subjectsOfVoucherCopyId: async () => [{ type: 'voucherCopy', id: COPY, voucherId: 'v-1' }],
          voucherCopy: async () => copyRow(),
          periods: async () => periods,
        },
        { ledger: { claim: null, grant, use: null, refund: null } },
      ).trace(USER, ORG, { key: COPY });
      if (result.status !== 'FOUND') throw new Error('not found');
      return result.trace.ledger[0];
    };
    // Touched two days later: still filed under when it was first confirmed.
    const confirmed = {
      status: 'SUBMITTED',
      suiTxDigest: 'G1',
      updatedAt: new Date(AT.getTime() + 2 * DAY),
      confirmedAt: AT,
    };
    expect(await grantOf(confirmed, [day])).toMatchObject({
      record: { status: 'CONFIRMED', confirmedAt: AT.toISOString() },
      sealedIn: { periodId: 'period-1' },
      sealedAbsent: null,
    });
    expect(await grantOf(confirmed, [dayV1])).toMatchObject({ sealedIn: null, sealedAbsent: 'NOT_IN_LEDGER' });
    expect(await grantOf(confirmed, [])).toMatchObject({ sealedIn: null, sealedAbsent: 'NOT_SEALED_YET' });
  });

  it("takes a grant's call from its acceptance: an API grant, a console give or a reissue", async () => {
    const grant = async (rows: TraceAuditRow[]) => {
      const result = await service(
        {
          subjectsOfVoucherCopyId: async () => [{ type: 'voucherCopy', id: COPY, voucherId: 'v-1' }],
          voucherCopy: async () => copyRow(),
          audits: async () => rows,
          calls: async () => [{ ...call, path: '/v1/rewards/vouchers/v-1/grant' }],
        },
        {
          ledger: {
            claim: null,
            grant: { status: 'PENDING', suiTxDigest: null, updatedAt: AT },
            use: null,
            refund: null,
          },
        },
      ).trace(USER, ORG, { key: COPY });
      if (result.status !== 'FOUND') throw new Error('not found');
      return result.trace.ledger;
    };
    expect(await grant([onCopy('voucher.grant.accepted')])).toEqual([
      {
        step: 'grant',
        // The fixture's command keeps no times.
        timeline: [],
        record: {
          status: 'PENDING',
          digest: null,
          confirmedAt: null,
          waiting: { reason: 'QUEUED', since: AT.toISOString() },
        },
        failureCode: null,
        request: expect.objectContaining({ requestId: REQ, path: '/v1/rewards/vouchers/v-1/grant' }),
        requestAbsent: null,
        expiredRequest: null,
        actor: null,
        via: null,
        sealedIn: null,
        sealedAbsent: 'NOT_CONFIRMED',
      },
    ]);
    expect((await grant([onCopy('voucher.given', { actorType: 'USER' })]))[0].requestAbsent).toBe('CONSOLE');
    expect((await grant([onCopy('voucher.reissued', { actorType: 'USER' })]))[0].requestAbsent).toBe('CONSOLE');
    // An event the worker recorded is not the grant's call.
    expect((await grant([onCopy('voucher.granted', { actorType: 'SYSTEM', requestId: null })]))[0].requestAbsent).toBe(
      'NOT_LOGGED',
    );
  });

  it("says a member's claim came from their portal, and lists a grant with no ledger record", async () => {
    const claimed = await service(
      {
        subjectsOfVoucherCopyId: async () => [{ type: 'voucherCopy', id: COPY, voucherId: 'v-1' }],
        voucherCopy: async () => copyRow({ claimTransactionId: 'claim-tx' }),
        audits: async () => [onCopy('voucher.claim.accepted', { actorType: 'MEMBER', requestId: null })],
      },
      { ledger: { claim: null, grant: null, use: null, refund: null } },
    ).trace(USER, ORG, { key: COPY });
    if (claimed.status !== 'FOUND') throw new Error('not found');
    expect(claimed.trace.ledger).toEqual([
      {
        step: 'claim',
        timeline: [],
        record: null,
        failureCode: null,
        request: null,
        requestAbsent: 'PORTAL',
        expiredRequest: null,
        actor: null,
        via: null,
        sealedIn: null,
        // A points transaction with no chain record never reaches the chain.
        sealedAbsent: 'NOT_IN_LEDGER',
      },
    ]);

    // The member's voucher read as gone from the ledger side: the grant is still listed, unrecorded.
    const noLedger = await service({
      subjectsOfVoucherCopyId: async () => [{ type: 'voucherCopy', id: COPY, voucherId: 'v-1' }],
      voucherCopy: async () => copyRow(),
    }).trace(USER, ORG, { key: COPY });
    if (noLedger.status !== 'FOUND') throw new Error('not found');
    expect(noLedger.trace.ledger.map((write) => [write.step, write.record, write.requestAbsent])).toEqual([
      ['grant', null, 'NOT_LOGGED'],
    ]);
    // A grant not queued yet is sealed once it is confirmed.
    expect(noLedger.trace.ledger[0].sealedAbsent).toBe('NOT_CONFIRMED');
  });
});
