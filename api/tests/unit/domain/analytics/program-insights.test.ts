import { describe, expect, it } from 'vitest';
import { signalsOf } from '#domain/analytics/program-insights.service.js';

const circulation = (earned: number, reversed = 0) => ({ earned, redeemed: 0, reversed, net: earned - reversed });
const calm = { active: 5, lapsing: 1 };

describe('signalsOf', () => {
  it('says nothing about a steady program', () => {
    expect(signalsOf(circulation(100), circulation(100), 200, 0, calm)).toEqual([]);
    expect(signalsOf(circulation(0), circulation(0), null, 0, calm)).toEqual([]);
  });

  it('flags a low budget, a swing in earning, many reversals, expiring vouchers and lapsing members', () => {
    expect(signalsOf(circulation(150, 30), circulation(100), 14, 3, { active: 1, lapsing: 4 })).toEqual([
      { code: 'BUDGET_LOW', value: 14 },
      { code: 'EARN_UP', value: 50 },
      { code: 'REVERSALS_HIGH', value: 20 },
      { code: 'VOUCHERS_EXPIRING', value: 3 },
      { code: 'MEMBERS_LAPSING', value: 4 },
    ]);
    expect(signalsOf(circulation(70), circulation(100), 15, 0, calm)).toEqual([{ code: 'EARN_DOWN', value: -30 }]);
  });
});
