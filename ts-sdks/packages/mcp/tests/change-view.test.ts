import { describe, expect, it } from 'vitest';
import { changeView, offerOf } from '../src/change-view.js';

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

describe('offerOf: every kind the voucher form offers', () => {
  const vnd = (text: string | null) => text?.replace(/\s/g, ' ');
  it.each([
    [
      {
        discountType: 'PERCENTAGE',
        discountValue: '20',
        terms: { kind: 'PERCENT_OFF', maxDiscountVnd: 50000, appliesTo: 'Drinks only' },
      },
      '20% off, up to 50.000 ₫, Drinks only',
    ],
    [{ terms: { kind: 'PERCENT_OFF' } }, 'Percent off'],
    [{ discountType: 'FIXED_AMOUNT' }, 'Amount off'],
    [{ discountType: 'FREE_ITEM', terms: { item: 'Cookie' } }, 'Free Cookie'],
    [{ discountType: 'FREE_ITEM' }, 'Free item'],
    [
      { terms: { kind: 'BUY_X_GET_Y', buyQuantity: 2, getQuantity: 1, item: 'Milk tea' } },
      'Buy 2 get 1 free: Milk tea',
    ],
    [{ terms: { kind: 'BUY_X_GET_Y' } }, 'Buy 1 get 1 free'],
    [
      { terms: { kind: 'FREE_SHIPPING', maxDiscountVnd: 20000, minOrderVnd: 100000 } },
      'Free delivery, up to 20.000 ₫, orders from 100.000 ₫',
    ],
    [{ terms: { kind: 'FREE_SHIPPING' } }, 'Free delivery'],
    [{ terms: { kind: 'FIXED_PRICE', item: 'Combo', priceVnd: 99000 } }, 'Combo for 99.000 ₫'],
    [{ terms: { kind: 'FIXED_PRICE' } }, 'Special offer for …'],
    [{ terms: { kind: 'CUSTOM', benefit: 'A tote bag' } }, 'A tote bag'],
    [{ terms: { kind: 'CUSTOM' } }, 'Custom reward'],
  ])('%j reads %s', (body, expected) => {
    expect(vnd(offerOf(body as Record<string, unknown>))).toBe(expected);
  });

  it('has nothing to say about an unknown kind, and shows a value that is not a number as it is', () => {
    expect(offerOf({ terms: { kind: 'MYSTERY' } })).toBeNull();
    expect(offerOf({})).toBeNull();
    expect(offerOf({ discountType: 'FIXED_AMOUNT', discountValue: 'abc' })).toBe('abc off');
  });
});

describe('changeView: the rest of the rows and titles', () => {
  const org = '/v1/console/organizations/org-a';
  const rowsOf = (view: ReturnType<typeof changeView>) =>
    Object.fromEntries((view.details ?? []).map(({ label, value }) => [label, value]));

  it('reads dates, a free voucher, no limits and a description', () => {
    const r = rowsOf(
      changeView({
        method: 'POST',
        path: `${org}/vouchers`,
        summary: 'Create …',
        body: {
          code: 'F',
          pointsCost: 0,
          totalSupply: null,
          perMemberLimit: null,
          startsAt: '2026-12-20T08:00:00+07:00',
          expiresAt: null,
          validForDays: 30,
          description: 'For new members',
        },
      }),
    );
    expect(r).toEqual({
      Code: 'F',
      'Points to claim': 'Free',
      Quantity: 'Unlimited',
      'Per member': 'No limit',
      'Claims open': '2026-12-20 08:00',
      'Claims close': 'No end',
      'Usable for': '30 days after claiming',
      Description: 'For new members',
    });
    const ends = rowsOf(
      changeView({
        method: 'PATCH',
        path: `${org}/vouchers/v1`,
        summary: 'Change …',
        body: { expiresAt: '2026-12-31T23:59:59+07:00' },
      }),
    );
    expect(ends).toEqual({ 'Claims close': '2026-12-31 23:59' });
  });

  it('names a batch whose offers differ, and one with no name or shared cost', () => {
    const r = rowsOf(
      changeView({
        method: 'POST',
        path: `${org}/voucher-batches`,
        summary: 'Import …',
        body: {
          items: [
            { code: 'A', pointsCost: 1, terms: { kind: 'CUSTOM', benefit: 'x' } },
            { code: 'B', pointsCost: 2, terms: { kind: 'CUSTOM', benefit: 'y' } },
          ],
        },
      }),
    );
    expect(r).toEqual({ Vouchers: '2', Codes: 'A, B', Offer: 'Differs by voucher' });
  });

  it('titles every action, and falls back to the summary or a plain title', () => {
    const title = (method: string, path: string, body: Record<string, unknown> = {}, summary = 'x') =>
      changeView({ method, path: `${org}${path}`, body, summary }).title;
    expect(title('POST', '/vouchers/v1/submit')).toBe('Submit a voucher for approval');
    expect(title('POST', '/voucher-batches/b1/activate')).toBe("Activate a batch's vouchers");
    expect(title('POST', '/campaigns')).toBe('Create a draft campaign');
    expect(title('PATCH', '/vouchers/v1', { status: 'PAUSED' })).toBe('Pause a voucher');
    expect(title('PATCH', '/vouchers/v1', { title: 'New' })).toBe('Change a voucher');
    expect(title('POST', '/elsewhere', {}, 'x'.repeat(80))).toBe('Make this change');
    expect(
      changeView({ method: 'POST', path: `${org}/campaigns/c1/pause`, body: {}, summary: 'Pause' }).details,
    ).toBeNull();
  });
});

describe('changeView: a change to part of an offer', () => {
  it('reads the rest of the offer from the voucher as it is now', () => {
    const view = changeView({
      method: 'PATCH',
      path: '/v1/console/organizations/org-a/vouchers/v1',
      summary: 'Change voucher …',
      body: { terms: { schema: 'octap.benefit.v1', kind: 'AMOUNT_OFF', minOrderVnd: 150000 } },
      current: { discountType: 'FIXED_AMOUNT', discountValue: '30000.00', terms: null },
    });
    expect(view.details?.[0]?.value.replace(/\s/g, ' ')).toBe('30.000 ₫ off, orders from 150.000 ₫');
  });

  it('never reads a missing amount as zero', () => {
    expect(offerOf({ discountType: 'FIXED_AMOUNT', discountValue: null })).toBe('Amount off');
    expect(offerOf({ discountType: 'PERCENTAGE', discountValue: null })).toBe('Percent off');
  });
});
