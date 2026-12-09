import { describe, expect, it } from 'vitest';
import { MONTH_MS, NEVER_EXPIRES_MS } from '@octap/contracts';
import { foldProgramRules } from '#infra/db/repositories/program-rule-changes.js';
import type { programRuleChanges } from '#infra/db/schema/programs.schema.js';

type Row = typeof programRuleChanges.$inferSelect;
const DAY = 86_400_000;
const t0 = new Date('2026-12-01T00:00:00.000Z');
const at = (days: number) => new Date(t0.getTime() + days * DAY);

function row(version: number, change: Row['change'], values: Partial<Row>, status: Row['status'] = 'APPLIED'): Row {
  return {
    id: `00000000-0000-4000-8000-00000000000${version}`,
    organizationId: '00000000-0000-4000-8000-0000000000aa',
    version,
    change,
    earnBps: null,
    pointValueVnd: null,
    expiryMs: null,
    noticeDays: null,
    favourable: true,
    announcedAt: t0,
    effectiveAt: t0,
    status,
    changeRequestId: null,
    appliedAt: status === 'APPLIED' ? t0 : null,
    ...values,
  };
}

const setUp = row(1, 'SET_UP', { earnBps: 300, pointValueVnd: 10, expiryMs: 24 * MONTH_MS, noticeDays: 45 });

describe('foldProgramRules', () => {
  it('is null before set-up, and while only changes not in force exist', () => {
    expect(foldProgramRules([])).toBeNull();
    expect(foldProgramRules([{ ...setUp, status: 'SCHEDULED' }])).toBeNull();
  });

  it('gives version 1 as the whole rules in force', () => {
    expect(foldProgramRules([setUp])).toEqual({
      current: {
        version: 1,
        change: 'SET_UP',
        earnBps: 300,
        pointValueVnd: 10,
        expiryMonths: 24,
        expiryDays: null,
        noticeDays: 45,
        announcedAt: t0.toISOString(),
        effectiveAt: t0.toISOString(),
        favourable: true,
      },
      upcoming: [],
      history: [expect.objectContaining({ version: 1 })],
    });
  });

  it('fills a set-up without a notice period with 30 days, and reads never and days', () => {
    const never = foldProgramRules([row(1, 'SET_UP', { earnBps: 100, pointValueVnd: 1, expiryMs: NEVER_EXPIRES_MS })]);
    expect(never!.current).toMatchObject({ noticeDays: 30, expiryMonths: null, expiryDays: null });
    const days = foldProgramRules([row(1, 'SET_UP', { earnBps: 100, pointValueVnd: 1, expiryMs: 365 * DAY })]);
    expect(days!.current).toMatchObject({ expiryMonths: null, expiryDays: 365 });
  });

  it('changes only what a version changed, newest first in history', () => {
    const rules = foldProgramRules([
      setUp,
      row(2, 'EARN_RATE', { earnBps: 500, effectiveAt: at(1) }),
      row(3, 'POINT_VALUE', { pointValueVnd: 20, effectiveAt: at(2) }),
      row(4, 'POINT_EXPIRY', { expiryMs: 36 * MONTH_MS, effectiveAt: at(3) }),
      row(5, 'NOTICE_PERIOD', { noticeDays: 90, effectiveAt: at(4) }),
    ])!;
    expect(rules.history.map((v) => v.version)).toEqual([5, 4, 3, 2, 1]);
    expect(rules.current).toMatchObject({
      version: 5,
      earnBps: 500,
      pointValueVnd: 20,
      expiryMonths: 36,
      noticeDays: 90,
    });
    expect(rules.history[3]).toMatchObject({
      version: 2,
      earnBps: 500,
      pointValueVnd: 10,
      expiryMonths: 24,
      noticeDays: 45,
    });
  });

  it('folds announced changes on top in date order, each with the whole rules it leads to', () => {
    // Version 3 was announced first but takes effect after version 4.
    const rules = foldProgramRules([
      setUp,
      row(2, 'EARN_RATE', { earnBps: 500, effectiveAt: at(1) }),
      row(3, 'POINT_VALUE', { pointValueVnd: 5, favourable: false, effectiveAt: at(45) }, 'SCHEDULED'),
      row(4, 'EARN_RATE', { earnBps: 200, favourable: false, effectiveAt: at(30) }, 'SCHEDULED'),
    ])!;
    expect(rules.current).toMatchObject({ version: 2, earnBps: 500, pointValueVnd: 10 });
    expect(rules.upcoming).toEqual([
      expect.objectContaining({ version: 4, earnBps: 200, pointValueVnd: 10, favourable: false }),
      expect.objectContaining({ version: 3, earnBps: 200, pointValueVnd: 5, favourable: false }),
    ]);
  });

  it('orders versions of the same date by version number', () => {
    const rules = foldProgramRules([
      setUp,
      row(3, 'EARN_RATE', { earnBps: 700, effectiveAt: at(1) }),
      row(2, 'EARN_RATE', { earnBps: 600, effectiveAt: at(1) }),
    ])!;
    expect(rules.current).toMatchObject({ version: 3, earnBps: 700 });
    expect(rules.history.map((v) => v.version)).toEqual([3, 2, 1]);
  });

  it('leaves out cancelled, failed and still-applying changes', () => {
    const rules = foldProgramRules([
      setUp,
      row(2, 'EARN_RATE', { earnBps: 100, effectiveAt: at(30) }, 'CANCELLED'),
      row(3, 'EARN_RATE', { earnBps: 900, effectiveAt: at(1) }, 'FAILED'),
      row(4, 'POINT_EXPIRY', { expiryMs: 36 * MONTH_MS, effectiveAt: at(1) }, 'APPLYING'),
    ])!;
    expect(rules.current.version).toBe(1);
    expect(rules.upcoming).toEqual([]);
    expect(rules.history).toHaveLength(1);
  });
});
