import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { PaymentTransferWorker } from '#domain/licensing/payment-transfer.worker.js';
import { SepayReconcileWorker } from '#domain/licensing/sepay-reconcile.worker.js';
import { signSepayWebhook } from '#domain/licensing/sepay-signature.js';
import { SepayApiClient, type SepayApiTransaction } from '#infra/clients/sepay/sepay-api.client.js';
import { PaymentTransfersRepository } from '#infra/db/repositories/payment-transfers.repository.js';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedLicensePlans, seedOrganization } from './support/db.js';

const SECRET = 'whsec-test-0123456789';
const HOUR = 3_600_000;

/** SePay's dates: Vietnam time, `YYYY-MM-DD HH:mm:ss`. */
const vnTime = (at: Date) => new Date(at.getTime() + 7 * HOUR).toISOString().slice(0, 19).replace('T', ' ');

describe('reconciliation with SePay (OCT-330, part 3)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let plans: Awaited<ReturnType<typeof seedLicensePlans>>;
  let nextId = 5000;
  /** What SePay's fake API answers, one entry per call, and the calls it got. */
  type Answer = { status?: number; headers?: Record<string, string>; body?: unknown };
  let answers: Answer[];
  let calls: Array<{ url: URL; headers: Record<string, string> }>;
  let sleeps: number[];
  let client: SepayApiClient;
  const repo = () => ctx.app.get(PaymentTransfersRepository, { strict: false });
  const reconcile = () => new SepayReconcileWorker(client, repo()).reconcileOnce();
  const work = () => new PaymentTransferWorker(repo()).pollOnce();
  const transfers = () => ctx.db.select().from(schema.paymentTransfers);

  /** A PENDING order, as the Owner would place it (part 1). */
  async function order() {
    const [row] = await ctx.db
      .insert(schema.licenseOrders)
      .values({
        organizationId: orgId,
        planId: plans.STARTER.id,
        tier: 'STARTER',
        planName: plans.STARTER.name,
        termMonths: 3,
        amountVnd: 2_970_000,
        monthlyPriceVnd: plans.STARTER.monthlyPriceVnd,
        entitlements: plans.STARTER.entitlements,
        paymentCode: `OCTAP${String((nextId += 1)).padStart(8, '0')}`,
        expiresAt: new Date(Date.now() + 24 * HOUR),
      })
      .returning();
    return row;
  }

  /** A transaction as SePay's API lists it, an hour ago. */
  const listed = (overrides: Partial<SepayApiTransaction> = {}): SepayApiTransaction => ({
    id: crypto.randomUUID(),
    transaction_date: vnTime(new Date(Date.now() - HOUR)),
    account_number: '0123456789',
    transfer_type: 'in',
    amount_in: 2_970_000,
    amount_out: 0,
    transaction_content: 'chuyen tien',
    reference_number: `FT${(nextId += 1)}`,
    code: null,
    bank_brand_name: 'MBBank',
    accumulated: 0,
    webhook_success: 0,
    ...overrides,
  });
  const page = (data: SepayApiTransaction[], hasMore = false) => ({
    body: { status: 'success', data, meta: { pagination: { has_more: hasMore } } },
  });

  /** The same transfer as SePay's webhook sends it, signed. */
  function deliver(transaction: SepayApiTransaction, webhookId: number) {
    const body = JSON.stringify({
      id: webhookId,
      gateway: transaction.bank_brand_name,
      transactionDate: transaction.transaction_date,
      accountNumber: transaction.account_number,
      code: transaction.code,
      content: transaction.transaction_content,
      transferType: 'in',
      transferAmount: transaction.amount_in,
      referenceCode: transaction.reference_number,
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    return ctx
      .http()
      .post('/v1/billing/sepay/webhook')
      .set('Content-Type', 'application/json')
      .set('X-SePay-Timestamp', timestamp)
      .set('X-SePay-Signature', signSepayWebhook(body, timestamp, SECRET))
      .send(body)
      .expect(200);
  }

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    vi.stubEnv('SEPAY_WEBHOOK_SECRET', SECRET);
    vi.stubEnv('SEPAY_API_TOKEN', 'sandbox-token');
    vi.stubEnv('SEPAY_API_BASE_URL', 'https://userapi-sandbox.sepay.vn/v2');
    await resetDb(ctx.db);
    plans = await seedLicensePlans(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
    answers = [];
    calls = [];
    sleeps = [];
    client = new SepayApiClient();
    client.sleep = async (ms) => {
      sleeps.push(ms);
    };
    client.fetch = async (input, init) => {
      calls.push({ url: new URL(String(input)), headers: (init?.headers ?? {}) as Record<string, string> });
      const answer: Answer = answers.shift() ?? page([]);
      return new Response(JSON.stringify(answer.body ?? {}), {
        status: answer.status ?? 200,
        headers: answer.headers,
      });
    };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('records a transfer whose webhook never arrived, and the worker then pays its order', async () => {
    const paid = await order();
    answers.push(page([listed({ code: paid.paymentCode })]));
    expect(await reconcile()).toEqual({ listed: 1, recorded: 1 });
    const [recorded] = await transfers();
    expect(recorded).toMatchObject({ source: 'RECONCILE', status: 'RECEIVED', sepayId: null, code: paid.paymentCode });
    expect(recorded.sepayTransactionId).toMatch(/^[0-9a-f-]{36}$/);

    expect(await work()).toBe(1);
    const [order_] = await ctx.db.select().from(schema.licenseOrders).where(eq(schema.licenseOrders.id, paid.id));
    expect(order_.status).toBe('PAID');
    expect(await ctx.db.select().from(schema.licenses)).toHaveLength(1);
  });

  it('asks SePay for the money in with the code, over the last 72 hours bar the last 30 minutes', async () => {
    const before = Date.now();
    await reconcile();
    const [call] = calls;
    expect(call.url.origin + call.url.pathname).toBe('https://userapi-sandbox.sepay.vn/v2/transactions');
    expect(call.headers.Authorization).toBe('Bearer sandbox-token');
    const q = call.url.searchParams;
    expect(Object.fromEntries(q)).toMatchObject({
      transfer_type: 'in',
      q: 'OCTAP',
      transaction_date_sort: 'asc',
      per_page: '100',
      page: '1',
    });
    const from = new Date(`${q.get('transaction_date_from')!.replace(' ', 'T')}+07:00`).getTime();
    const to = new Date(`${q.get('transaction_date_to')!.replace(' ', 'T')}+07:00`).getTime();
    expect(Math.abs(before - 72 * HOUR - from)).toBeLessThan(5_000);
    expect(Math.abs(before - HOUR / 2 - to)).toBeLessThan(5_000);
  });

  it('leaves alone a transfer the webhook recorded, and gives it the API id', async () => {
    const paid = await order();
    const transaction = listed({ code: paid.paymentCode });
    await deliver(transaction, 777);
    answers.push(page([transaction]));
    expect(await reconcile()).toEqual({ listed: 1, recorded: 0 });
    const rows = await transfers();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'WEBHOOK', sepayId: 777, sepayTransactionId: transaction.id });
  });

  it('records once a transfer reconciled first whose webhook comes late', async () => {
    const paid = await order();
    const transaction = listed({ code: paid.paymentCode });
    answers.push(page([transaction]));
    await reconcile();
    await deliver(transaction, 778);
    const rows = await transfers();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'RECONCILE', sepayId: 778, sepayTransactionId: transaction.id });
  });

  it('records once a transfer the webhook and the reconciliation record at the same moment', async () => {
    const transaction = listed({ code: 'OCTAP99999999' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    // The webhook's row is inserted, not committed: the reconciliation can't see it.
    const webhook = ctx.db.transaction(async (tx) => {
      await tx.insert(schema.paymentTransfers).values({
        sepayId: 790,
        source: 'WEBHOOK',
        gateway: 'MBBank',
        accountNumber: transaction.account_number,
        transferType: 'in',
        amountVnd: transaction.amount_in,
        code: 'OCTAP99999999',
        content: transaction.transaction_content,
        referenceCode: transaction.reference_number,
        transactionAt: new Date(),
        raw: {},
      });
      held();
      await gate;
    });
    await holding;
    answers.push(page([transaction]));
    const reconciled = reconcile();
    // Let the reconciliation reach its insert and wait on the webhook's row.
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await webhook;
    expect(await reconciled).toEqual({ listed: 1, recorded: 0 });
    const rows = await transfers();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'WEBHOOK', sepayId: 790 });
  });

  it('tells a transfer without a bank reference by its time, amount and code', async () => {
    const paid = await order();
    const transaction = listed({ code: paid.paymentCode, reference_number: null });
    await deliver(transaction, 779);
    answers.push(page([transaction]));
    expect(await reconcile()).toEqual({ listed: 1, recorded: 0 });
    // Another transfer with the same amount and code but a minute later is its own.
    answers.push(
      page([
        listed({
          code: paid.paymentCode,
          reference_number: null,
          transaction_date: vnTime(new Date(Date.now() - HOUR + 60_000)),
        }),
      ]),
    );
    expect(await reconcile()).toEqual({ listed: 1, recorded: 1 });
  });

  it('reads the same window again without recording twice', async () => {
    const transaction = listed({ code: 'OCTAP99999999' });
    answers.push(page([transaction]), page([transaction]));
    expect(await reconcile()).toEqual({ listed: 1, recorded: 1 });
    expect(await reconcile()).toEqual({ listed: 1, recorded: 0 });
    expect(await transfers()).toHaveLength(1);
  });

  it('reads every page, spaced under the rate limit, and waits out a 429', async () => {
    answers.push(
      page([listed({ code: 'OCTAP00000001' })], true),
      { status: 429, headers: { 'Retry-After': '2' }, body: { status: 'error', error_code: 'rate_limited' } },
      page([listed({ code: 'OCTAP00000002' })]),
    );
    expect(await reconcile()).toEqual({ listed: 2, recorded: 2 });
    expect(calls.map((call) => call.url.searchParams.get('page'))).toEqual(['1', '2', '2']);
    expect(sleeps).toEqual([400, 2_000]);
  });

  it('records nothing when SePay fails, and the next pass tries again', async () => {
    answers.push({ status: 401, body: { status: 'error', error_code: 'unauthorized' } });
    expect(await reconcile()).toEqual({ listed: 0, recorded: 0 });
    expect(await transfers()).toEqual([]);
  });

  it('skips money going out, and does nothing at all without a token', async () => {
    answers.push(page([listed({ transfer_type: 'out', amount_in: 0, amount_out: 100_000 })]));
    expect(await reconcile()).toEqual({ listed: 0, recorded: 0 });

    vi.stubEnv('SEPAY_API_TOKEN', '');
    calls = [];
    expect(await reconcile()).toEqual({ listed: 0, recorded: 0 });
    expect(calls).toEqual([]);
  });
});
