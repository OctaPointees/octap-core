import { describe, expect, it, vi } from 'vitest';
import {
  OctaApiError,
  OctaPointClient,
  OctaSdkError,
  OctaRequestAbortedError,
  OctaNetworkError,
  createOctaPointClient,
} from '../src/index.js';

const jsonHeaders = { get: (h: string) => (h.toLowerCase() === 'content-type' ? 'application/json' : null) };
const textHeaders = { get: () => 'text/plain' };

/** A fetch double that records every call and answers with `respond(url, init)`. */
function recordingFetch(respond: (url: string, init: RequestInit) => unknown = () => ({})) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
  const fetchFn = vi.fn(async (url: string | URL, init: RequestInit = {}) => {
    calls.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    return { ok: true, status: 200, headers: jsonHeaders, json: async () => respond(String(url), init) };
  });
  return { calls, fetchFn: fetchFn as unknown as typeof fetch, last: () => calls[calls.length - 1] };
}

describe('OctaPointClient', () => {
  it('verifyCustomer posts the token with the API key and returns the verified customer', async () => {
    const customer = { endUserId: 'eu-1', suiAddress: '0xabc', memberId: null, active: false };
    const { fetchFn, last } = recordingFetch(() => customer);
    const client = createOctaPointClient({ credentials: { apiKey: 'test-key' }, fetchFn });

    await expect(client.verifyCustomer('google-jwt')).resolves.toEqual(customer);

    expect(last()).toMatchObject({
      method: 'POST',
      url: 'https://api.octap.biz/v1/identity/verify',
      body: { idToken: 'google-jwt' },
      headers: { authorization: 'Bearer test-key' },
    });
  });

  it('updates voucher lifecycle fields through the authenticated public PATCH method', async () => {
    const { fetchFn, last } = recordingFetch(() => ({ id: 'voucher-1', status: 'PAUSED' }));
    const client = createOctaPointClient({ credentials: { apiKey: 'test-key' }, organizationId: 'org-1', fetchFn });
    const voucher = await client.updateVoucher('voucher-1', { status: 'PAUSED', totalSupply: null });
    expect(voucher.status).toBe('PAUSED');
    expect(last()).toMatchObject({
      method: 'PATCH',
      url: 'https://api.octap.biz/v1/rewards/vouchers/voucher-1',
      body: { status: 'PAUSED', totalSupply: null },
      headers: { authorization: 'Bearer test-key', 'x-organization-id': 'org-1' },
    });
  });
  it('earnPoints and reservePosRedemption send authenticated JSON requests, with a per-call org override', async () => {
    const { fetchFn, last } = recordingFetch((_url, init) => {
      const body = JSON.parse(String(init.body));
      return { transactionId: 'tx-sdk-1', purchaseAmount: body.purchaseAmount, newBalance: 200 };
    });
    const client = createOctaPointClient({
      baseUrl: 'https://api.octap.network/',
      organizationId: 'org-123',
      credentials: { apiKey: 'secret-key-xyz' },
      fetchFn,
    });

    const earn = await client.earnPoints({
      organizationEndUserId: 'user-456',
      purchaseAmount: 100,
      idempotencyKey: 'idem-key-1',
    });

    expect(last()).toEqual({
      url: 'https://api.octap.network/v1/credits/earn',
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: 'Bearer secret-key-xyz',
        'x-organization-id': 'org-123',
      },
      body: { organizationEndUserId: 'user-456', purchaseAmount: 100, idempotencyKey: 'idem-key-1' },
    });
    expect(earn).toMatchObject({ transactionId: 'tx-sdk-1', newBalance: 200 });

    await client.reservePosRedemption(
      {
        organizationEndUserId: 'user-456',
        pointsAmount: 50,
        idempotencyKey: 'idem-key-2',
        orderReference: 'order-1',
        discountAmount: 25000,
        currency: 'VND',
      },
      { organizationId: 'org-override' },
    );
    expect(last().url).toBe('https://api.octap.network/v1/credits/redeem/reserve');
    expect(last().headers['x-organization-id']).toBe('org-override');
  });

  it('getBalance and listTransactions query the credits API (GETs carry no content-type)', async () => {
    const { fetchFn, last } = recordingFetch((url) =>
      url.includes('/balance')
        ? { confirmedBalance: 500, asOfCheckpoint: '100' }
        : { items: [{ id: 'tx-1' }], nextCursor: 'tx-1' },
    );
    const client = new OctaPointClient({ baseUrl: 'https://api.octap.network', fetchFn });

    expect((await client.getBalance('user-1')).confirmedBalance).toBe(500);
    expect(last().url).toBe('https://api.octap.network/v1/credits/members/user-1/balance');
    expect(last().headers).toEqual({ accept: 'application/json' });

    expect(await client.listTransactions('user-1', { limit: 10 })).toEqual({
      items: [{ id: 'tx-1' }],
      nextCursor: 'tx-1',
    });
    expect(last().url).toBe('https://api.octap.network/v1/credits/members/user-1/transactions?limit=10');

    await client.listTransactions('user-1', { limit: 10, cursor: 'tx-1' });
    expect(last().url).toBe('https://api.octap.network/v1/credits/members/user-1/transactions?limit=10&cursor=tx-1');

    await client.listTransactions('user-1');
    expect(last().url).toBe('https://api.octap.network/v1/credits/members/user-1/transactions');
  });

  it('the (programId, memberId) getBalance overload returns the snake_case BalanceSnapshot', async () => {
    const snapshot = {
      confirmedBalance: 5,
      pendingEarn: 1,
      pendingRedemption: 2,
      asOfCheckpoint: null,
      observedAt: 'now',
      stale: true,
    };
    const { fetchFn, last } = recordingFetch(() => snapshot);
    const client = new OctaPointClient({ fetchFn });

    expect(await client.getBalance('program-1', 'user-1')).toEqual({
      confirmed_balance: '5',
      pending_earn: '1',
      pending_redemption: '2',
      as_of_checkpoint: '0',
      observed_at: 'now',
      stale: true,
    });
    expect(last().url).toBe('https://api.octap.biz/v1/credits/members/user-1/balance?programId=program-1');

    const withCheckpoint = new OctaPointClient({
      fetchFn: recordingFetch(() => ({ ...snapshot, asOfCheckpoint: '42' })).fetchFn,
    });
    expect((await withCheckpoint.getBalance('program-1', 'user-1')).as_of_checkpoint).toBe('42');
  });

  it('voucher lifecycle (create, list, get, claim, redeem, listMember)', async () => {
    const { fetchFn, last } = recordingFetch((url, init) => {
      if (url.includes('/claim')) return { serialCode: 'DISCOUNT-ABC123' };
      if (url.endsWith('/redeem')) return { serialCode: JSON.parse(String(init.body)).serialCode, status: 'REDEEMED' };
      return { id: 'v-10' };
    });
    const client = createOctaPointClient({ baseUrl: 'https://api.octap.network', fetchFn });

    await client.createVoucher({ code: 'DISCOUNT', title: '10% Off', discountType: 'PERCENTAGE', pointsCost: 100 });
    expect(last()).toMatchObject({ url: 'https://api.octap.network/v1/rewards/vouchers', method: 'POST' });

    await client.listVouchers();
    expect(last()).toMatchObject({ url: 'https://api.octap.network/v1/rewards/vouchers', method: 'GET' });

    await client.getVoucher('v-10');
    expect(last().url).toBe('https://api.octap.network/v1/rewards/vouchers/v-10');

    expect(
      (await client.claimVoucher('v-10', { organizationEndUserId: 'user-1', idempotencyKey: 'claim-1' })).serialCode,
    ).toBe('DISCOUNT-ABC123');
    expect(last().url).toBe('https://api.octap.network/v1/rewards/vouchers/v-10/claim');

    await client.grantVoucher('v-10', { organizationEndUserId: 'user-1', idempotencyKey: 'grant-1' });
    expect(last()).toMatchObject({ url: 'https://api.octap.network/v1/rewards/vouchers/v-10/grant', method: 'POST' });

    await client.reissueVoucher('o-7', { idempotencyKey: 'reissue-1', reason: 'Booking B-42 cancelled' });
    expect(last()).toMatchObject({
      url: 'https://api.octap.network/v1/rewards/claims/o-7/reissue',
      method: 'POST',
      body: { idempotencyKey: 'reissue-1', reason: 'Booking B-42 cancelled' },
    });

    await client.prepareVoucherUse({ serialCode: 'DISCOUNT-ABC123', idempotencyKey: 'use-1' });
    expect(last()).toMatchObject({ url: 'https://api.octap.network/v1/rewards/vouchers/use', method: 'POST' });

    await client.prepareVoucherUse({
      serialCodes: ['A-1', 'B-2'],
      idempotencyKey: 'order-1',
      orderReference: 'ORDER-1',
    });
    expect(last()).toMatchObject({
      url: 'https://api.octap.network/v1/rewards/vouchers/use',
      method: 'POST',
      body: { serialCodes: ['A-1', 'B-2'], idempotencyKey: 'order-1', orderReference: 'ORDER-1' },
    });

    await client.finalizeVoucherUse({ digest: 'd', signature: 's' });
    expect(last()).toMatchObject({ url: 'https://api.octap.network/v1/rewards/vouchers/use/finalize', method: 'POST' });

    await client.listMemberVouchers('user-1');
    expect(last().url).toBe('https://api.octap.network/v1/rewards/members/user-1/vouchers');

    await client.listVoucherCopies('v-1');
    expect(last()).toMatchObject({ url: 'https://api.octap.network/v1/rewards/vouchers/v-1/copies', method: 'GET' });
    await client.listVoucherCopies('v-1', {
      status: 'AVAILABLE,REDEEMED',
      serial: 'COFFEE-',
      limit: 10,
      cursor: 'c-1',
    });
    expect(last().url).toBe(
      'https://api.octap.network/v1/rewards/vouchers/v-1/copies?status=AVAILABLE%2CREDEEMED&serial=COFFEE-&limit=10&cursor=c-1',
    );
  });

  it('throws OctaApiError on error responses, reading the server message', async () => {
    const fetchFn = vi.fn(async () => ({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      headers: jsonHeaders,
      json: async () => ({ message: 'Insufficient points balance' }),
    })) as unknown as typeof fetch;

    const err = await createOctaPointClient({ fetchFn })
      .reservePosRedemption({
        organizationEndUserId: 'user-1',
        pointsAmount: 9999,
        idempotencyKey: 'idem',
        orderReference: 'order-1',
        discountAmount: 25000,
        currency: 'VND',
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(OctaApiError);
    expect(err).toBeInstanceOf(OctaSdkError);
    expect(err).toMatchObject({
      statusCode: 400,
      statusText: 'Bad Request',
      message: 'Insufficient points balance',
      name: 'OctaApiError',
    });
  });

  it('reads a text body for non-JSON responses and tolerates malformed JSON', async () => {
    const textFetch = vi.fn(async () => ({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      headers: textHeaders,
      text: async () => 'upstream down',
    }));
    const err = (await new OctaPointClient({ fetchFn: textFetch as unknown as typeof fetch })
      .listVouchers()
      .catch((e: unknown) => e)) as OctaApiError;
    expect(err.responseBody).toBe('upstream down');
    expect(err.message).toBe('API request failed with status 502 (Bad Gateway)');

    const brokenJson = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: jsonHeaders,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON');
      },
    }));
    expect(await new OctaPointClient({ fetchFn: brokenJson as unknown as typeof fetch }).listVouchers()).toBeNull();

    const noContentType = vi.fn(async () => ({
      ok: true,
      status: 204,
      headers: { get: () => null },
      text: async () => '',
    }));
    expect(await new OctaPointClient({ fetchFn: noContentType as unknown as typeof fetch }).listVouchers()).toBe('');
  });

  it('wraps a network failure in OctaSdkError naming the request', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;
    await expect(new OctaPointClient({ fetchFn }).listVouchers()).rejects.toThrow('Network request failed');

    const stringFailure = vi.fn(async () => {
      throw 'offline';
    }) as unknown as typeof fetch;
    await expect(new OctaPointClient({ fetchFn: stringFailure }).listVouchers()).rejects.toThrow(
      /Network request failed/,
    );
  });

  it('resolves base URL and fetch from a REST transport, and falls back to global fetch', async () => {
    const { fetchFn, last } = recordingFetch(() => []);
    await new OctaPointClient({ transport: { kind: 'rest', baseUrl: 'https://t.example', fetchFn } }).listVouchers();
    expect(last().url).toBe('https://t.example/v1/rewards/vouchers');

    const global = recordingFetch(() => []);
    vi.stubGlobal('fetch', global.fetchFn);
    await new OctaPointClient({ transport: { kind: 'rest', baseUrl: 'https://t.example' } }).listVouchers();
    expect(global.last().url).toBe('https://t.example/v1/rewards/vouchers');
  });

  it('refuses to construct without any fetch implementation', () => {
    vi.stubGlobal('fetch', undefined);
    expect(() => new OctaPointClient()).toThrow(/Global fetch is not available/);
  });
});

describe('OctaApiError', () => {
  it('joins an array of validation messages, and honours an explicit message', () => {
    expect(new OctaApiError(400, 'Bad Request', { message: ['a is required', 'b is required'] }).message).toBe(
      'a is required, b is required',
    );
    expect(new OctaApiError(500, 'Oops', null, 'custom').message).toBe('custom');
  });
});

describe('customer-signed voucher claims', () => {
  it('reads claim state and finalizes with a customer signature without a merchant credential', async () => {
    const { fetchFn, last } = recordingFetch(() => ({ status: 'AVAILABLE' }));
    const client = createOctaPointClient({ fetchFn });
    expect((await client.getVoucherClaim('coupon')).status).toBe('AVAILABLE');
    expect(last().url).toContain('/v1/rewards/claims/coupon');
    await client.finalizeVoucherClaim({ digest: 'digest', signature: 'customer-signature' });
    expect(last()).toMatchObject({ method: 'POST', body: { digest: 'digest', signature: 'customer-signature' } });
    expect(last().headers.authorization).toBeUndefined();
  });

  it('accepts per-request options like every other client method', async () => {
    const { fetchFn, last } = recordingFetch(() => ({ status: 'AVAILABLE' }));
    const client = createOctaPointClient({ fetchFn });
    await client.getVoucherClaim('coupon', { organizationId: 'org-override' });
    expect(last().headers['x-organization-id']).toBe('org-override');
    await client.finalizeVoucherClaim({ digest: 'digest', signature: 'sig' }, { organizationId: 'org-override' });
    expect(last().headers['x-organization-id']).toBe('org-override');
  });
});

describe('voucher refund policy SDK', () => {
  it('reads the policy and lists its versions through tenant-scoped API methods', async () => {
    const { fetchFn, last } = recordingFetch(() => ({ version: 1 }));
    const client = createOctaPointClient({ credentials: { apiKey: 'reader' }, fetchFn });
    const signal = new AbortController().signal;
    await client.getVoucherRefundPolicy({ signal, organizationId: 'org' });
    expect(last()).toMatchObject({
      method: 'GET',
      url: 'https://api.octap.biz/v1/rewards/refund-policy',
      headers: { 'x-organization-id': 'org' },
    });
    await client.listVoucherRefundPolicyHistory();
    expect(last()).toMatchObject({ method: 'GET', url: 'https://api.octap.biz/v1/rewards/refund-policy/history' });
    await client.listVoucherRefundPolicyHistory(
      { limit: 2, beforeVersion: 7 },
      { organizationId: 'another-org', signal },
    );
    expect(last()).toMatchObject({
      method: 'GET',
      url: 'https://api.octap.biz/v1/rewards/refund-policy/history?limit=2&beforeVersion=7',
      headers: { 'x-organization-id': 'another-org' },
    });
  });
});

describe('merchant route coverage and cancellation', () => {
  it('reads webhook endpoints and deliveries with per-request options, and changes nothing', async () => {
    const { fetchFn, last } = recordingFetch();
    const client = new OctaPointClient({ credentials: { apiKey: 'server-key' }, fetchFn });
    const options = { organizationId: 'tenant' };
    const calls = [
      [() => client.listWebhookEndpoints(options), '/endpoints', 'GET'],
      [() => client.listWebhookDeliveries(options), '/deliveries', 'GET'],
    ] as const;
    for (const [call, path, method] of calls) {
      await call();
      expect(last()).toMatchObject({
        url: `https://api.octap.biz/v1/webhooks${path}`,
        method,
        headers: { authorization: 'Bearer server-key', 'x-organization-id': 'tenant' },
      });
    }
    // Managing webhooks and the refund policy is the Owner's, in the console (0.2.0).
    for (const removed of [
      'registerWebhookEndpoint',
      'disableWebhookEndpoint',
      'enableWebhookEndpoint',
      'rotateWebhookSecret',
      'replayWebhookDelivery',
      'setVoucherRefundPolicy',
    ])
      expect(removed in client).toBe(false);
  });
  it('reads the on-chain evidence: organization history, program and a member reconciliation', async () => {
    const { fetchFn, calls } = recordingFetch(() => ({}));
    const client = new OctaPointClient({ fetchFn });

    await client.listOrganizationTransactions({ type: 'EARN', status: 'CONFIRMED', memberId: 'm-1', limit: 10 });
    await client.listOrganizationTransactions();
    await client.listOrganizationTransactions({ credentialId: 'key-1' });
    await client.getProgram({ organizationId: 'org' });
    await client.getProgramRules();
    await client.getBalanceReconciliation('member/1');
    await client.getVoucherTermsLedger('v/1');
    await client.getVoucherOwnershipLedger('m-1', 'o/1');

    expect(calls.map(({ url, method }) => ({ url, method }))).toEqual([
      {
        url: 'https://api.octap.biz/v1/credits/transactions?limit=10&type=EARN&status=CONFIRMED&memberId=m-1',
        method: 'GET',
      },
      { url: 'https://api.octap.biz/v1/credits/transactions', method: 'GET' },
      { url: 'https://api.octap.biz/v1/credits/transactions?credentialId=key-1', method: 'GET' },
      { url: 'https://api.octap.biz/v1/credits/program', method: 'GET' },
      { url: 'https://api.octap.biz/v1/credits/program/rules', method: 'GET' },
      { url: 'https://api.octap.biz/v1/credits/members/member%2F1/reconciliation', method: 'GET' },
      { url: 'https://api.octap.biz/v1/rewards/vouchers/v%2F1/ledger', method: 'GET' },
      { url: 'https://api.octap.biz/v1/rewards/members/m-1/vouchers/o%2F1/ledger', method: 'GET' },
    ]);
    expect(calls[3].headers).toMatchObject({ 'x-organization-id': 'org' });
  });
  it('reads the issuance budget', async () => {
    const { fetchFn, last } = recordingFetch(() => ({ remaining: 10 }));
    await expect(new OctaPointClient({ fetchFn }).getIssuanceBudget({ organizationId: 'org' })).resolves.toEqual({
      remaining: 10,
    });
    expect(last()).toMatchObject({
      url: 'https://api.octap.biz/v1/credits/budget',
      method: 'GET',
      headers: { 'x-organization-id': 'org' },
    });
  });
  it('reads the license', async () => {
    const { fetchFn, last } = recordingFetch(() => ({ organizationId: 'org', license: null, usage: null }));
    await expect(new OctaPointClient({ fetchFn }).getLicense({ organizationId: 'org' })).resolves.toEqual({
      organizationId: 'org',
      license: null,
      usage: null,
    });
    expect(last()).toMatchObject({
      url: 'https://api.octap.biz/v1/license',
      method: 'GET',
      headers: { 'x-organization-id': 'org' },
    });
  });
  it('reverses the path transaction with only the command body and supports POS finalize', async () => {
    const { fetchFn, last } = recordingFetch();
    const client = new OctaPointClient({ fetchFn });
    await client.reverseTransaction({ transactionId: 'tx/path', idempotencyKey: 'same-key', reason: 'refund' });
    expect(last()).toMatchObject({
      url: 'https://api.octap.biz/v1/credits/transactions/tx%2Fpath/reverse',
      body: { idempotencyKey: 'same-key', reason: 'refund' },
    });
    await client.finalizePosRedemption({ digest: 'digest', signature: 'customer-signature' });
    expect(last()).toMatchObject({
      url: 'https://api.octap.biz/v1/credits/redeem/finalize',
      body: { digest: 'digest', signature: 'customer-signature' },
    });
  });
  it('cancels a pending redemption by its path id, and a voucher use by its key', async () => {
    const { fetchFn, last } = recordingFetch();
    const client = new OctaPointClient({ fetchFn });
    await client.cancelRedemption('tx/path');
    expect(last()).toMatchObject({ url: 'https://api.octap.biz/v1/credits/redeem/tx%2Fpath/cancel', method: 'POST' });
    await client.cancelVoucherUse({ idempotencyKey: 'use-1' });
    expect(last()).toMatchObject({
      url: 'https://api.octap.biz/v1/rewards/vouchers/use/cancel',
      body: { idempotencyKey: 'use-1' },
    });
  });
  it('passes program ID, tenant and cancellation to both balance overloads', async () => {
    const signal = new AbortController().signal;
    const { fetchFn, last } = recordingFetch(() => ({}));
    const client = new OctaPointClient({ fetchFn });
    await client.getBalance('program/1', 'member/1', { organizationId: 'org', signal });
    expect(last().url).toBe('https://api.octap.biz/v1/credits/members/member%2F1/balance?programId=program%2F1');
    expect((fetchFn as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1].signal).toBe(signal);
    await client.getBalance('member', { organizationId: 'org', signal });
    expect(last().headers['x-organization-id']).toBe('org');
  });
  it('distinguishes aborts and preserves network causes without retrying', async () => {
    const cause = new Error('offline');
    const failing = vi.fn(async () => {
      throw cause;
    });
    await expect(new OctaPointClient({ fetchFn: failing }).listVouchers()).rejects.toMatchObject({
      name: 'OctaNetworkError',
      cause,
    });
    expect(failing).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const pendingFetch = vi.fn(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    await expect(
      new OctaPointClient({ fetchFn: pendingFetch }).listVouchers({ signal: controller.signal }),
    ).rejects.toBeInstanceOf(OctaRequestAbortedError);
    expect(new OctaNetworkError(cause)).toBeInstanceOf(OctaSdkError);
  });
  it('exposes the status, body and retry-after of an API error', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ message: 'Slow down' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '5' },
        }),
    );
    await expect(new OctaPointClient({ fetchFn }).listVouchers()).rejects.toMatchObject({
      statusCode: 429,
      retryAfter: '5',
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('voucher batches SDK (OCT-303)', () => {
  it('creates, lists, reads, activates and archives a batch', async () => {
    const { fetchFn, last } = recordingFetch(() => ({}));
    const client = createOctaPointClient({ credentials: { apiKey: 'writer' }, fetchFn });
    const items = [{ code: 'A', title: 'A', discountType: 'FREE_ITEM' as const }];

    await client.createVouchers(items);
    expect(last()).toMatchObject({
      method: 'POST',
      url: 'https://api.octap.biz/v1/rewards/voucher-batches',
      body: { items },
    });
    expect(last().body).not.toHaveProperty('dryRun');
    await client.createVouchers(items, { dryRun: true }, { organizationId: 'org' });
    expect(last()).toMatchObject({ body: { items, dryRun: true }, headers: { 'x-organization-id': 'org' } });

    await client.listVoucherBatches();
    expect(last()).toMatchObject({ method: 'GET', url: 'https://api.octap.biz/v1/rewards/voucher-batches' });
    await client.listVoucherBatches({ includeArchived: true });
    expect(last().url).toBe('https://api.octap.biz/v1/rewards/voucher-batches?includeArchived=true');

    await client.listCampaigns();
    expect(last()).toMatchObject({ method: 'GET', url: 'https://api.octap.biz/v1/campaigns' });
    await client.listCampaigns({ live: true });
    expect(last().url).toBe('https://api.octap.biz/v1/campaigns?live=true');
    await client.getCampaign('c/1');
    expect(last()).toMatchObject({ method: 'GET', url: 'https://api.octap.biz/v1/campaigns/c%2F1' });

    await client.getMembership();
    expect(last()).toMatchObject({ method: 'GET', url: 'https://api.octap.biz/v1/membership' });
    await client.getMemberProfile('m/1');
    expect(last()).toMatchObject({ method: 'GET', url: 'https://api.octap.biz/v1/members/m%2F1' });
    await client.getMemberLevel('m/1');
    expect(last()).toMatchObject({ method: 'GET', url: 'https://api.octap.biz/v1/membership/members/m%2F1' });
    await client.setMemberLevel('m/1', { levelId: null });
    expect(last()).toMatchObject({
      method: 'PUT',
      url: 'https://api.octap.biz/v1/membership/members/m%2F1/level',
      body: { levelId: null },
    });

    await client.getVoucherBatch('b/1');
    expect(last()).toMatchObject({ method: 'GET', url: 'https://api.octap.biz/v1/rewards/voucher-batches/b%2F1' });
    await client.activateVoucherBatch('b-1');
    expect(last()).toMatchObject({
      method: 'POST',
      url: 'https://api.octap.biz/v1/rewards/voucher-batches/b-1/activate',
    });
    await client.createVouchers(items, { name: 'catalog.csv' });
    expect(last().body).toEqual({ items, name: 'catalog.csv' });
    await client.createVouchers(items, { campaignId: 'c-1' });
    expect(last().body).toEqual({ items, campaignId: 'c-1' });
    await client.pauseVoucherBatch('b-1');
    expect(last()).toMatchObject({ method: 'POST', url: 'https://api.octap.biz/v1/rewards/voucher-batches/b-1/pause' });
    await client.resumeVoucherBatch('b-1');
    expect(last()).toMatchObject({
      method: 'POST',
      url: 'https://api.octap.biz/v1/rewards/voucher-batches/b-1/resume',
    });
    await client.archiveVoucherBatch('b-1');
    expect(last()).toMatchObject({
      method: 'POST',
      url: 'https://api.octap.biz/v1/rewards/voucher-batches/b-1/archive',
    });
  });
});
