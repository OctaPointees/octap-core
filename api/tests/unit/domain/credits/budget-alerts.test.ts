import { describe, expect, it } from 'vitest';
import {
  daysLeftOf,
  topUpNeededFor,
  usedPercentOf,
  warningThresholdFor,
} from '#domain/credits/issuance-budget.service.js';
import { parseBudgetAlerts } from '#domain/credits/budget-alerts.service.js';
import { budgetAlertEmail } from '#domain/credits/budget-alert-email.js';
import { operationShardIndex } from '@octap/chain';

const shards = (...remaining: number[]) =>
  remaining.map((value, index) => ({ shardId: `s${index}`, remaining: value }));
const valid = { usedPercents: [80, 95], daysLeft: 14, dailyPoints: null, quietHours: null, email: true };

describe('usedPercentOf and warningThresholdFor', () => {
  it('judges the fullest shard, rounded down', () => {
    expect(usedPercentOf(1000, shards(500, 500))).toBe(0);
    expect(usedPercentOf(1000, shards(250, 500))).toBe(50);
    expect(usedPercentOf(1000, shards(500, 99))).toBe(80);
    expect(usedPercentOf(1000, shards(0))).toBe(100);
    expect(usedPercentOf(0, shards(0))).toBe(0);
  });

  it('gives the highest of the Owner’s percentages reached, or null', () => {
    expect(warningThresholdFor(79, [80, 95])).toBeNull();
    expect(warningThresholdFor(80, [80, 95])).toBe(80);
    expect(warningThresholdFor(99, [50, 80, 95])).toBe(95);
    expect(warningThresholdFor(60, [50, 80])).toBe(50);
  });
});

describe('daysLeftOf', () => {
  it('is the fullest shard times the shards, at the last 30 days’ pace', () => {
    expect(daysLeftOf(shards(3000), 3000)).toBe(30);
    expect(daysLeftOf(shards(1000, 200), 3000)).toBe(4);
  });

  it('is null before the first earn: no pace, no alert', () => {
    expect(daysLeftOf(shards(3000), 0)).toBeNull();
  });
});

describe('topUpNeededFor', () => {
  const ids = ['s0', 's1'];
  const keyOn = (shard: number) => {
    for (let i = 0; ; i++) if (operationShardIndex(new TextEncoder().encode(`k${i}`), 2) === shard) return `k${i}`;
  };

  it('is nothing without waiting earns', () => {
    expect(topUpNeededFor(ids, shards(0, 0), [])).toBe(0);
  });

  it('is the shard shortest of its earns, times the shards, since a top-up is split evenly', () => {
    const waiting = [
      { idempotencyKey: keyOn(0), points: 300 },
      { idempotencyKey: keyOn(0), points: 200 },
      { idempotencyKey: keyOn(1), points: 100 },
    ];
    expect(topUpNeededFor(ids, shards(100, 100), waiting)).toBe(800);
    expect(topUpNeededFor(ids, shards(500, 100), waiting)).toBe(0);
  });
});

describe('parseBudgetAlerts', () => {
  it('sorts the percentages and drops repeats', () => {
    expect(parseBudgetAlerts({ ...valid, usedPercents: [95, 50, 95] }).usedPercents).toEqual([50, 95]);
  });

  it('needs at least one percentage, at most five, each 1–99', () => {
    expect(() => parseBudgetAlerts({ ...valid, usedPercents: [] })).toThrow(/at least one/);
    expect(() => parseBudgetAlerts({ ...valid, usedPercents: [10, 20, 30, 40, 50, 60] })).toThrow(/at most 5/);
    expect(() => parseBudgetAlerts({ ...valid, usedPercents: [100] })).toThrow(/1 to 99/);
    expect(() => parseBudgetAlerts({ ...valid, usedPercents: [0] })).toThrow(/1 to 99/);
    expect(() => parseBudgetAlerts({ ...valid, usedPercents: [80.5] })).toThrow(/1 to 99/);
  });

  it('takes null as off and refuses values out of bounds', () => {
    expect(parseBudgetAlerts({ ...valid, daysLeft: null, dailyPoints: 5000, quietHours: 24 })).toEqual({
      usedPercents: [80, 95],
      daysLeft: null,
      dailyPoints: 5000,
      quietHours: 24,
      email: true,
    });
    expect(() => parseBudgetAlerts({ ...valid, daysLeft: 0 })).toThrow(/daysLeft/);
    expect(() => parseBudgetAlerts({ ...valid, quietHours: 169 })).toThrow(/quietHours/);
    expect(() => parseBudgetAlerts({ ...valid, dailyPoints: undefined })).toThrow(/dailyPoints/);
    expect(() => parseBudgetAlerts({ ...valid, email: 'yes' })).toThrow(/email/);
    expect(() => parseBudgetAlerts(null)).toThrow(/body/);
  });
});

describe('budgetAlertEmail', () => {
  const context = {
    organizationId: 'org-1',
    organizationName: 'Thread & Co.',
    organizationSlug: 'thread-co',
    timeZone: 'Asia/Ho_Chi_Minh',
    to: 'owner@example.com',
  };
  const low = {
    threshold: 80,
    remaining: 20_000,
    capacity: 100_000,
    daysLeft: 9,
    daysLeftThreshold: 14,
    awaitingEarns: 0,
    awaitingPoints: 0,
  };

  it('names the percentage used, in English then Vietnamese, with the console link when set', () => {
    process.env.BUSINESS_CONSOLE_URL = 'https://console.example.com/';
    const { subject, text } = budgetAlertEmail({
      ...context,
      event: { type: 'budget.low', data: { trigger: 'USED_PERCENT', ...low } },
    });
    delete process.env.BUSINESS_CONSOLE_URL;
    expect(subject).toBe('Thread & Co.: 80% of the points budget is used');
    expect(text).toContain('20,000 points are left');
    expect(text).toContain('đã dùng 80% budget điểm');
    expect(text).toContain('https://console.example.com/organizations/thread-co/settings/program');
  });

  it('covers days left, a busy day, a quiet spell and earns waiting, without a link when unset', () => {
    const days = budgetAlertEmail({
      ...context,
      event: { type: 'budget.low', data: { trigger: 'DAYS_LEFT', ...low } },
    });
    expect(days.subject).toContain('about 9 more days');
    expect(days.text).toContain('under Settings, Program');

    const busy = budgetAlertEmail({
      ...context,
      event: {
        type: 'budget.issuance_unusual',
        data: { trigger: 'DAILY_ABOVE', points: 12_000, threshold: 10_000, date: '2026-12-18', lastEarnAt: null },
      },
    });
    expect(busy.subject).toContain('12,000 points issued today');
    expect(busy.text).toContain('API keys');

    const quiet = budgetAlertEmail({
      ...context,
      event: {
        type: 'budget.issuance_unusual',
        data: {
          trigger: 'NO_EARNS',
          points: 0,
          threshold: 24,
          date: '2026-12-18',
          lastEarnAt: '2026-12-17T01:00:00Z',
        },
      },
    });
    expect(quiet.subject).toContain('no points issued in 24 hours');

    const waiting = budgetAlertEmail({
      ...context,
      event: {
        type: 'credits.earn.awaiting_budget',
        data: { earns: 3, points: 4500, awaitingUntil: '2026-12-21T05:00:00Z' },
      },
    });
    expect(waiting.text).toContain('3 earns (4,500 points)');
    expect(waiting.text).toContain('không đủ cho 3 lượt tích điểm');
  });
});
