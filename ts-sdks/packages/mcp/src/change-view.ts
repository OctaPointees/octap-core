/**
 * How a prepared change reads on the OctaP card (`console-app.ts`): a title for the action, and its fields
 * as labelled rows read from the request Core will run, so the card shows exactly what is made. The same
 * words as the console assistant's confirmation card. `details` is null when the request carries no
 * field worth a row (an activation, an approval): the card then shows the summary.
 */
export interface ChangeView {
  title: string;
  details: Array<{ label: string; value: string }> | null;
}

const money = new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND', maximumFractionDigits: 0 });
const count = new Intl.NumberFormat('en-US');
const vnd = (value: unknown) => (Number.isFinite(Number(value)) ? money.format(Number(value)) : String(value));

const ACTIONS: Array<{ method: string; pattern: RegExp; title: string }> = [
  { method: 'POST', pattern: /\/vouchers$/, title: 'Create a draft voucher' },
  { method: 'POST', pattern: /\/vouchers\/[^/]+\/submit$/, title: 'Submit a voucher for approval' },
  { method: 'POST', pattern: /\/vouchers\/[^/]+\/withdraw$/, title: 'Take a voucher back to draft' },
  { method: 'POST', pattern: /\/vouchers\/[^/]+\/approve$/, title: 'Approve a voucher' },
  { method: 'POST', pattern: /\/vouchers\/[^/]+\/reject$/, title: 'Reject a voucher' },
  { method: 'POST', pattern: /\/voucher-batches$/, title: 'Import vouchers' },
  { method: 'POST', pattern: /\/voucher-batches\/[^/]+\/activate$/, title: "Activate a batch's vouchers" },
  { method: 'POST', pattern: /\/voucher-batches\/[^/]+\/pause$/, title: "Pause a batch's vouchers" },
  { method: 'POST', pattern: /\/voucher-batches\/[^/]+\/resume$/, title: "Resume a batch's vouchers" },
  { method: 'POST', pattern: /\/voucher-batches\/[^/]+\/archive$/, title: 'Archive a batch' },
  { method: 'POST', pattern: /\/campaigns$/, title: 'Create a draft campaign' },
];
const STATUS_TITLES: Record<string, string> = {
  ACTIVE: 'Activate a voucher',
  PAUSED: 'Pause a voucher',
  DRAFT: 'Take a voucher back to draft',
};

function titleOf(method: string, path: string, body: Record<string, unknown>, summary: string): string {
  const found = ACTIONS.find((action) => action.method === method && action.pattern.test(path));
  if (found) return found.title;
  const campaign = /\/campaigns\/[^/]+\/(activate|pause|resume|end|archive)$/.exec(path);
  if (campaign) return `${campaign[1]![0]!.toUpperCase()}${campaign[1]!.slice(1)} a campaign`;
  if (method === 'PATCH' && /\/vouchers\/[^/]+$/.test(path))
    return (typeof body.status === 'string' && STATUS_TITLES[body.status]) || 'Change a voucher';
  // Otherwise the summary's opening words: "Rename the API key POS: …" reads "Rename the API key POS".
  const opening = summary.split(/[:.]/)[0]!.trim();
  return opening.length > 0 && opening.length <= 60 ? opening : 'Make this change';
}

/** The offer a voucher makes, as the voucher form words it: "30.000 ₫ off, orders from 150.000 ₫". */
export function offerOf(body: Record<string, unknown>): string | null {
  const terms = (body.terms ?? {}) as Record<string, unknown>;
  const value = body.discountValue ?? undefined;
  const has = (key: string) => terms[key] !== undefined && terms[key] !== null;
  const kind =
    (typeof terms.kind === 'string' && terms.kind) ||
    ({ PERCENTAGE: 'PERCENT_OFF', FIXED_AMOUNT: 'AMOUNT_OFF', FREE_ITEM: 'FREE_ITEM' } as Record<string, string>)[
      String(body.discountType)
    ];
  const parts: string[] = [];
  switch (kind) {
    case 'PERCENT_OFF':
      parts.push(value != null ? `${Number(value)}% off` : 'Percent off');
      if (has('maxDiscountVnd')) parts.push(`up to ${vnd(terms.maxDiscountVnd)}`);
      break;
    case 'AMOUNT_OFF':
      parts.push(value != null ? `${vnd(value)} off` : 'Amount off');
      break;
    case 'FREE_ITEM':
      parts.push(`Free ${typeof terms.item === 'string' ? terms.item : 'item'}`);
      break;
    case 'BUY_X_GET_Y':
      parts.push(
        `Buy ${String(terms.buyQuantity ?? 1)} get ${String(terms.getQuantity ?? 1)} free${terms.item ? `: ${String(terms.item)}` : ''}`,
      );
      break;
    case 'FREE_SHIPPING':
      parts.push('Free delivery');
      if (has('maxDiscountVnd')) parts.push(`up to ${vnd(terms.maxDiscountVnd)}`);
      break;
    case 'FIXED_PRICE':
      parts.push(`${String(terms.item ?? 'Special offer')} for ${has('priceVnd') ? vnd(terms.priceVnd) : '…'}`);
      break;
    case 'CUSTOM':
      parts.push(String(terms.benefit ?? 'Custom reward'));
      break;
    default:
      return null;
  }
  if (has('minOrderVnd')) parts.push(`orders from ${vnd(terms.minOrderVnd)}`);
  if (typeof terms.appliesTo === 'string') parts.push(terms.appliesTo);
  return parts.join(', ');
}

/** "2026-12-31T23:59:59+07:00" reads "2026-12-31 23:59". */
const when = (value: unknown) => String(value).replace('T', ' ').slice(0, 16);

/** A voucher's fields as rows, in the order a person reads them; only the fields the request sets. */
function voucherRows(body: Record<string, unknown>, creating: boolean, current?: Record<string, unknown>) {
  const rows: Array<{ label: string; value: string }> = [];
  const add = (label: string, value: string | null) => value !== null && rows.push({ label, value });
  if (typeof body.code === 'string') add('Code', body.code);
  if (typeof body.title === 'string') add('Title', body.title);
  // A change to some offer fields reads with the rest of the voucher's offer as it is now: "30.000 ₫ off,
  // orders from 150.000 ₫", not "Amount off, orders from 150.000 ₫".
  if (body.terms !== undefined || body.discountType !== undefined || body.discountValue !== undefined)
    add(
      'Offer',
      offerOf({
        discountType: body.discountType ?? current?.discountType,
        discountValue: body.discountValue ?? current?.discountValue,
        terms: body.terms ?? current?.terms,
      }),
    );
  if (body.pointsCost !== undefined)
    add('Points to claim', Number(body.pointsCost) === 0 ? 'Free' : `${count.format(Number(body.pointsCost))} points`);
  if (body.totalSupply !== undefined || creating)
    add('Quantity', body.totalSupply == null ? 'Unlimited' : count.format(Number(body.totalSupply)));
  if (body.perMemberLimit !== undefined)
    add('Per member', body.perMemberLimit == null ? 'No limit' : `${count.format(Number(body.perMemberLimit))}`);
  if (body.startsAt != null) add('Claims open', when(body.startsAt));
  if (body.expiresAt !== undefined) add('Claims close', body.expiresAt == null ? 'No end' : when(body.expiresAt));
  if (body.validForDays != null) add('Usable for', `${count.format(Number(body.validForDays))} days after claiming`);
  if (typeof body.description === 'string' && body.description) add('Description', body.description);
  return rows;
}

function batchRows(body: Record<string, unknown>) {
  const items = (body.items as Array<Record<string, unknown>>).filter((item) => item && typeof item === 'object');
  const codes = items.map((item) => String(item.code));
  const rows: Array<{ label: string; value: string }> = [];
  if (typeof body.name === 'string' && body.name) rows.push({ label: 'Batch', value: body.name });
  rows.push({ label: 'Vouchers', value: count.format(items.length) });
  if (codes.length)
    rows.push({
      label: 'Codes',
      value: codes.length <= 4 ? codes.join(', ') : `${codes.slice(0, 3).join(', ')} … ${codes.at(-1)}`,
    });
  const offers = [...new Set(items.map((item) => offerOf(item)))];
  if (offers.length === 1 && offers[0]) rows.push({ label: 'Offer', value: offers[0] });
  else if (offers.some(Boolean)) rows.push({ label: 'Offer', value: 'Differs by voucher' });
  const costs = [...new Set(items.map((item) => Number(item.pointsCost)).filter(Number.isFinite))];
  if (costs.length === 1) rows.push({ label: 'Points to claim', value: `${count.format(costs[0]!)} points each` });
  return rows;
}

export function changeView(change: {
  method: string;
  path: string;
  body: Record<string, unknown>;
  summary: string;
  current?: Record<string, unknown>;
}): ChangeView {
  const title = titleOf(change.method, change.path, change.body, change.summary);
  const voucherPath = /\/vouchers(\/[^/]+)?$/.test(change.path);
  const rows = Array.isArray(change.body.items)
    ? batchRows(change.body)
    : voucherPath
      ? voucherRows(change.body, change.method === 'POST', change.current)
      : [];
  return { title, details: rows.length > 0 ? rows : null };
}
