import { describe, expect, it } from 'vitest';
import { changeView } from '../src/change-view.js';

const org = '/v1/console/organizations/org-a';
const rows = (view: ReturnType<typeof changeView>) =>
  Object.fromEntries((view.details ?? []).map(({ label, value }) => [label, value]));

describe('changeView: a prepared change as the OctaP card shows it', () => {
  it('reads a new voucher as its fields, the offer in words', () => {
    const view = changeView({
      method: 'POST',
      path: `${org}/vouchers`,
      summary: 'Create a draft voucher code: D1-30K; …',
      body: {
        code: 'D1-30K',
        title: 'Giảm 30.000đ',
        pointsCost: 1500,
        discountType: 'FIXED_AMOUNT',
        discountValue: '30000',
        totalSupply: 100,
        perMemberLimit: 2,
        terms: { schema: 'octap.benefit.v1', kind: 'AMOUNT_OFF', minOrderVnd: 150000 },
        status: 'DRAFT',
      },
    });
    expect(view.title).toBe('Create a draft voucher');
    const r = rows(view);
    expect(Object.keys(r)).toEqual(['Code', 'Title', 'Offer', 'Points to claim', 'Quantity', 'Per member']);
    expect(r.Offer).toMatch(/^30\.000\s?₫ off, orders from 150\.000\s?₫$/);
    expect(r['Points to claim']).toBe('1,500 points');
  });

  it('reads a batch as its count, codes and shared offer', () => {
    const item = (code: string) => ({
      code,
      title: 'x',
      pointsCost: 800,
      discountType: 'PERCENTAGE',
      discountValue: '10',
      terms: { kind: 'PERCENT_OFF', maxDiscountVnd: 40000 },
    });
    const r = rows(
      changeView({
        method: 'POST',
        path: `${org}/voucher-batches`,
        summary: 'Import …',
        body: { name: 'B10', items: ['A-1', 'A-2', 'A-3', 'A-4', 'A-5'].map(item) },
      }),
    );
    expect(r).toMatchObject({
      Batch: 'B10',
      Vouchers: '5',
      Codes: 'A-1, A-2, A-3 … A-5',
      'Points to claim': '800 points each',
    });
    expect(r.Offer).toMatch(/^10% off, up to 40\.000\s?₫$/);
  });

  it('names an activation and other actions, with no rows when nothing is worth one', () => {
    const activate = changeView({
      method: 'PATCH',
      path: `${org}/vouchers/v1`,
      summary: 'Activate voucher …',
      body: { status: 'ACTIVE', expectedUpdatedAt: 'x' },
    });
    expect(activate).toEqual({ title: 'Activate a voucher', details: null });
    expect(changeView({ method: 'POST', path: `${org}/campaigns/c1/end`, summary: 'End …', body: {} }).title).toBe(
      'End a campaign',
    );
    expect(
      changeView({
        method: 'PATCH',
        path: `${org}/api-credentials/k1`,
        summary: 'Rename the API key POS: …',
        body: { name: 'x' },
      }).title,
    ).toBe('Rename the API key POS');
  });
});
