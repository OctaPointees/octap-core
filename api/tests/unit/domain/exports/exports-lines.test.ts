import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, GoneException, NotFoundException } from '@nestjs/common';
import { ExportsService, type ExportPlan } from '#domain/exports/exports.service.js';

const PAGE = 1_000;
const at = new Date('2026-11-01T00:00:00Z');

/** A repository whose pages come back full once, then short: every dataset's cursor gets used. */
function pagedRepository() {
  const pages = <T>(make: (i: number) => T) => {
    let call = 0;
    return vi.fn(async () => Array.from({ length: call++ === 0 ? PAGE : 2 }, (_, i) => make(i)));
  };
  return {
    transactionsPage: pages((i) => ({ cursorAt: `t${i}`, id: `tx-${i}`, createdAt: at })),
    membersPage: pages((i) => ({ id: `m-${i}`, joinedAt: at, lastActivityAt: null })),
    vouchersPage: pages((i) => ({ cursorAt: `v${i}`, id: `own-${i}`, claimedAt: at })),
    // Like the real query, never more than the `limit` it was asked for.
    auditPage: (() => {
      let call = 0;
      return vi.fn(async (_org: string, _range: unknown, limit: number) =>
        Array.from({ length: Math.min(limit, call++ === 0 ? PAGE : 2) }, (_, i) => ({
          sequence: i + 1,
          occurredAt: at,
          changes: i % 2 ? null : { a: 1 },
        })),
      );
    })(),
    countTransactions: vi.fn(async () => 1),
    countMembers: vi.fn(async () => 1),
    countVouchers: vi.fn(async () => 1),
    countAudit: vi.fn(async () => 1),
    timeZoneOf: vi.fn(async () => 'UTC'),
    recordExport: vi.fn(async () => undefined),
  };
}

function setup() {
  const exports = pagedRepository();
  const organizations = {
    withAccess: vi.fn(async (_u: string, _o: string, _m: boolean, work: (tx: unknown) => unknown) => work({})),
    withOwnerAccess: vi.fn(async (_u: string, _o: string, work: (tx: unknown) => unknown) => work({})),
  };
  const analytics = {
    dailyTrendOf: vi.fn(async () => [{ start: at, earned: 5, redeemed: 1 }]),
  };
  const redis = { set: vi.fn(async () => 'OK'), getdel: vi.fn(async () => null as string | null) };
  const service = new ExportsService(organizations as never, exports as never, analytics as never, redis as never);
  return { service, exports, redis };
}

const plan = (dataset: ExportPlan['dataset'], filters: Record<string, string> = {}): ExportPlan => ({
  organizationId: 'o',
  dataset,
  range: { from: at, to: new Date('2026-11-03T00:00:00Z') },
  filters,
  timeZone: 'UTC',
  rows: 0,
  filename: 'x.csv',
});

async function collect(lines: AsyncIterable<string>) {
  const out: string[] = [];
  for await (const line of lines) out.push(line);
  return out;
}

describe('ExportsService.lines', () => {
  it.each(['transactions', 'members', 'vouchers', 'audit-log'] as const)(
    'pages %s through to the end, from the last row of each page',
    async (dataset) => {
      const { service, exports } = setup();
      const lines = await collect(
        service.lines({
          ...plan(dataset, dataset === 'audit-log' ? { action: 'export.' } : {}),
          // As counted when the export was planned.
          rows: PAGE + 2,
        }),
      );
      expect(lines).toHaveLength(1 + PAGE + 2);
      const read = {
        transactions: exports.transactionsPage,
        members: exports.membersPage,
        vouchers: exports.vouchersPage,
        'audit-log': exports.auditPage,
      }[dataset];
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it('writes the audit log as it was counted, not the entries added since (such as this export)', async () => {
    const { service, exports } = setup();
    // PAGE + 2 entries are there now; PAGE + 1 were counted, before this export recorded itself.
    const lines = await collect(service.lines({ ...plan('audit-log', { action: 'export.' }), rows: PAGE + 1 }));
    expect(lines).toHaveLength(1 + PAGE + 1);
    expect(exports.auditPage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(exports.auditPage).mock.calls[1][2]).toBe(1);
  });

  it('stops at a short page when fewer entries are there than were counted', async () => {
    const { service, exports } = setup();
    const lines = await collect(service.lines({ ...plan('audit-log', { action: 'export.' }), rows: PAGE + 5 }));
    expect(lines).toHaveLength(1 + PAGE + 2);
    expect(exports.auditPage).toHaveBeenCalledTimes(2);
  });

  it('reads nothing past the header when nothing was counted', async () => {
    const { service, exports } = setup();
    expect(await collect(service.lines({ ...plan('audit-log', { action: 'export.' }), rows: 0 }))).toHaveLength(1);
    expect(exports.auditPage).not.toHaveBeenCalled();
  });

  it('writes the program report one line per day', async () => {
    const { service } = setup();
    expect(await collect(service.lines(plan('program-report')))).toEqual([
      '﻿day_utc,earned,redeemed\r\n',
      '2026-11-01,5,1\r\n',
    ]);
  });
});

describe('ExportsService filters and links', () => {
  it('refuses every malformed filter', async () => {
    const { service } = setup();
    const refuse = (file: string, input: Record<string, unknown>) =>
      expect(service.plan('u', 'o', file, input)).rejects.toThrow(BadRequestException);
    await refuse('transactions.csv', { from: 'yesterday' });
    await refuse('transactions.csv', { from: '2026-11-02T00:00:00Z', to: '2026-11-01T00:00:00Z' });
    await refuse('transactions.csv', { status: 'LOST' });
    await refuse('transactions.csv', { memberId: 42 });
    await refuse('audit-log.csv', { action: 42 });
    await refuse('vouchers.csv', { type: 'EARN' });
    await expect(service.plan('u', 'o', 'nope.csv', {})).rejects.toThrow(NotFoundException);
  });

  it('counts each dataset its own way', async () => {
    const { service, exports } = setup();
    expect((await service.plan('u', 'o', 'vouchers.csv', {})).rows).toBe(1);
    expect((await service.plan('u', 'o', 'audit-log.csv', { action: 'voucher.created' })).rows).toBe(1);
    const report = await service.plan('u', 'o', 'program-report.csv', {
      from: '2026-11-01T00:00:00Z',
      to: '2026-11-03T00:00:00Z',
    });
    expect(report.rows).toBe(3);
    expect(exports.countAudit).toHaveBeenCalledWith('o', expect.anything(), 'voucher.created');
  });

  it('needs PUBLIC_API_URL and a dataset for a link, and a live token to use one', async () => {
    const { service, redis } = setup();
    delete process.env.PUBLIC_API_URL;
    await expect(service.createLink('u', 'o', { dataset: 'transactions' })).rejects.toThrow('PUBLIC_API_URL');
    process.env.PUBLIC_API_URL = 'https://api.test';
    try {
      await expect(service.createLink('u', 'o', {})).rejects.toThrow(BadRequestException);
      const link = await service.createLink('u', 'o', { dataset: 'members', ignored: 1 } as never).catch((e) => e);
      expect(link).toBeInstanceOf(BadRequestException);
      const made = await service.createLink('u', 'o', { dataset: 'transactions', type: 'EARN' });
      expect(made.url).toMatch(/^https:\/\/api\.test\/v1\/exports\/[\w-]+\/octap-transactions-/);
      expect(redis.set).toHaveBeenCalledWith(
        expect.stringMatching(/^export-link:[0-9a-f]{64}$/),
        expect.any(String),
        'EX',
        300,
      );
      await expect(service.fromLink('bad token!')).rejects.toThrow(NotFoundException);
      await expect(service.fromLink('a'.repeat(32))).rejects.toThrow(GoneException);
      redis.getdel.mockResolvedValueOnce(
        JSON.stringify({ userId: 'u', organizationId: 'o', dataset: 'vouchers', input: {} }),
      );
      expect((await service.fromLink('a'.repeat(32))).dataset).toBe('vouchers');
    } finally {
      delete process.env.PUBLIC_API_URL;
    }
  });
});
