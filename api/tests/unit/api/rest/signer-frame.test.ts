import { Transaction } from '@mysten/sui/transactions';
import { blake2b } from '@noble/hashes/blake2.js';
import { messageWithIntent } from '@mysten/sui/cryptography';
import { Secp256r1PublicKey } from '@mysten/sui/keypairs/secp256r1';
import { fromBase64, toBase64 } from '@mysten/sui/utils';
import { verifyTransactionSignature } from '@mysten/sui/verify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONFIRM_DELAY_MS,
  PENDING_KEY_MS,
  MAX_KEY_LIFE_MS,
  signerFrame,
  type SignerFrameEnv,
} from '#api/rest/signer-frame.script.js';
import { renderSignerFramePage, signerFramePolicy } from '#api/rest/signer-frame.page.js';

/**
 * The script of the Core-hosted signing frame (trust.md §9.3). It runs in the frame on OctaP's
 * origin; these tests drive it with a fake window, real WebCrypto and a fake Core.
 */
const SHOP = 'https://shop.example';
const ORG = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = `0x${'c'.repeat(64)}`;

interface Harness {
  replies: Array<{ message: Record<string, unknown>; targetOrigin: string }>;
  approvals: unknown[];
  send(data: unknown, origin?: string, source?: unknown): Promise<Record<string, unknown> | undefined>;
  parent: { postMessage: ReturnType<typeof vi.fn> };
  setNow(ms: number): void;
  /** `summaries`: one per approval, in order, before falling back to `summary`; `refuse`: the approvals (1-based) Core refuses. */
  approve: {
    ok: boolean;
    failWith?: number | 'network';
    summary?: unknown;
    summaries?: unknown[];
    refuse?: number[];
    gate?: Promise<void>;
  };
  /** The customer's answer in the confirmation, and each summary the frame showed. */
  customer: { confirms: boolean; asked: unknown[]; answer?: () => Promise<boolean> };
  /** The `show` requests the frame sent its parent, in order. */
  shows: Array<{ message: Record<string, unknown>; targetOrigin: string }>;
  /** The ids of the sign requests the frame said wait for the customer, in order. */
  waits: number[];
  /** What the frame told Core the customer cancelled, in order; `declineFails` makes Core unreachable for it. */
  declines: Array<{ organizationId: string; transactionBytes: string; credentials: unknown }>;
  declineFails?: boolean;
}

const SUMMARY = {
  kind: 'POINTS_REDEMPTION',
  organizationName: 'Thread & Co.',
  pointsAmount: 1500,
  vouchers: [],
};

let txSeed = 0;
async function txBytes() {
  const tx = new Transaction();
  tx.setSender(CUSTOMER);
  tx.setGasOwner(`0x${'5'.repeat(64)}`);
  tx.setGasPrice(1000);
  tx.setGasBudget(10_000_000);
  tx.setGasPayment([{ objectId: `0x${'9'.repeat(64)}`, version: '1', digest: '11111111111111111111111111111111' }]);
  tx.moveCall({ target: `0x${'a'.repeat(64)}::credit_account::redeem`, arguments: [tx.pure.u64(++txSeed)] });
  return toBase64(await tx.build());
}

function start(
  options: {
    topLevel?: boolean;
    store?: SignerFrameEnv['store'];
    organizationId?: string;
    indexedDB?: IDBFactory;
    /** Leave out the test's stand-in for the customer: the frame then has no way to ask. */
    noConfirm?: boolean;
    /** The frame's own page (a fake DOM), and the browser's language: the frame asks there. */
    document?: Document;
    language?: string;
  } = {},
): Harness {
  let now = Date.UTC(2026, 11, 9, 8);
  let listener: ((event: { data: unknown; origin: string; source: unknown }) => void) | undefined;
  const replies: Harness['replies'] = [];
  const approvals: unknown[] = [];
  const approve: Harness['approve'] = { ok: true, summary: SUMMARY };
  const customer: Harness['customer'] = { confirms: true, asked: [] };
  const shows: Harness['shows'] = [];
  const waits: Harness['waits'] = [];
  const declines: Harness['declines'] = [];
  const control = { declineFails: false };
  const frame: Record<string, unknown> = {
    addEventListener: (type: string, fn: typeof listener) => {
      if (type === 'message') listener = fn;
    },
  };
  const parent = { postMessage: vi.fn() };
  frame.parent = options.topLevel ? frame : parent;
  let resolveReply: ((message: Record<string, unknown>) => void) | undefined;
  const source = {
    postMessage: (message: Record<string, unknown>, targetOrigin: string) => {
      if (message.type === 'show') {
        shows.push({ message, targetOrigin });
        return;
      }
      if (message.type === 'waiting') {
        waits.push(message.id as number);
        return;
      }
      replies.push({ message, targetOrigin });
      resolveReply?.(message);
    },
  };
  parent.postMessage.mockImplementation(source.postMessage);
  signerFrame(
    {
      organizationId: options.organizationId ?? ORG,
      allowedOrigins: [SHOP, 'http://localhost:3000'],
      approvePath: '/v1/identity/signer/approve',
      declinePath: '/v1/identity/signer/decline',
    },
    {
      self: frame as never,
      crypto: globalThis.crypto,
      now: () => now,
      store: options.store,
      indexedDB: options.indexedDB,
      document: options.document,
      language: options.language,
      ...(options.noConfirm || options.document
        ? {}
        : {
            confirm: async ({ summaries, order }) => {
              // One transaction, no order: the summary alone, as most tests read it.
              customer.asked.push(summaries.length === 1 && !order ? summaries[0] : { summaries, order });
              return customer.answer ? customer.answer() : customer.confirms;
            },
          }),
      fetch: (async (path: string, init: RequestInit) => {
        const body = JSON.parse(init.body as string) as { transactionBytes: string };
        if (path === '/v1/identity/signer/decline') {
          if (control.declineFails) throw new TypeError('Failed to fetch');
          declines.push({ ...JSON.parse(init.body as string), credentials: init.credentials });
          return new Response(JSON.stringify({ status: 'CANCELLED' }), { status: 200 });
        }
        approvals.push({ path, ...JSON.parse(init.body as string), credentials: init.credentials });
        if (approve.gate) await approve.gate;
        if (approve.failWith === 'network') throw new TypeError('Failed to fetch');
        if (approve.failWith) return new Response('{}', { status: approve.failWith });
        if (!approve.ok || approve.refuse?.includes(approvals.length))
          return new Response(JSON.stringify({ message: 'OctaP did not prepare this transaction for this store.' }), {
            status: 403,
          });
        const digest = blake2b(messageWithIntent('TransactionData', fromBase64(body.transactionBytes)), { dkLen: 32 });
        const summary = approve.summaries?.length ? approve.summaries.shift() : approve.summary;
        return new Response(JSON.stringify({ signingDigest: toBase64(digest), summary }), {
          status: 200,
        });
      }) as never,
    },
  );
  return {
    replies,
    approvals,
    parent,
    approve,
    customer,
    shows,
    waits,
    declines,
    get declineFails() {
      return control.declineFails;
    },
    set declineFails(fails: boolean | undefined) {
      control.declineFails = !!fails;
    },
    setNow: (ms) => (now = ms),
    send: (data, origin = SHOP, from = parent) =>
      new Promise((resolve) => {
        resolveReply = resolve;
        listener?.({ data, origin, source: from });
        // Ignored messages get no answer: give the frame a moment, then report none.
        setTimeout(() => resolve(undefined), 200);
      }),
  };
}

const request = (id: number, type: string, extra: Record<string, unknown> = {}) => ({
  octapSigner: 1,
  id,
  type,
  ...extra,
});

async function newKey(h: Harness) {
  const reply = await h.send(request(1, 'createKey'));
  return reply!.publicKey as string;
}

describe('the signing frame', () => {
  let h: Harness;
  beforeEach(() => {
    h = start();
  });

  it('tells its parent it is ready, addressed to each allowed website only', () => {
    expect(h.parent.postMessage).toHaveBeenCalledWith({ octapSigner: 1, type: 'ready' }, SHOP);
    expect(h.parent.postMessage).toHaveBeenCalledWith({ octapSigner: 1, type: 'ready' }, 'http://localhost:3000');
    expect(h.parent.postMessage.mock.calls.every(([, target]) => target !== '*')).toBe(true);
  });

  it('makes a P-256 key that cannot be exported, and hands out only its public half', async () => {
    const generate = vi.spyOn(globalThis.crypto.subtle, 'generateKey');
    const reply = await h.send(request(1, 'createKey'));
    expect(generate).toHaveBeenCalledWith({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    generate.mockRestore();
    expect(reply).toMatchObject({ octapSigner: 1, id: 1, ok: true });
    const key = new Secp256r1PublicKey(fromBase64(reply!.publicKey as string).slice(1));
    expect(fromBase64(reply!.publicKey as string)[0]).toBe(0x02);
    expect(key.toSuiPublicKey()).toBe(reply!.publicKey);
    expect(Object.keys(reply!).sort()).toEqual(['id', 'octapSigner', 'ok', 'publicKey']);
  });

  it('signs a transaction Core approves for this organization, with a signature Sui accepts', async () => {
    const publicKey = await newKey(h);
    await h.send(request(2, 'activate', { publicKey, expiresAt: Date.UTC(2026, 11, 9, 20) }));
    // Enough signatures that some would come out high-S without normalisation.
    for (let i = 0; i < 12; i++) {
      const bytes = await txBytes();
      const reply = await h.send(request(10 + i, 'sign', { publicKey, transactionBytes: bytes }));
      expect(reply).toMatchObject({ ok: true });
      const signer = await verifyTransactionSignature(fromBase64(bytes), reply!.signature as string);
      expect(signer.toSuiPublicKey()).toBe(publicKey);
    }
    expect(h.approvals[0]).toEqual({
      path: '/v1/identity/signer/approve',
      organizationId: ORG,
      transactionBytes: expect.any(String),
      origin: SHOP,
      credentials: 'omit',
    });
  });

  it("shows the customer Core's summary, asks its parent to show the frame, and signs only on their yes", async () => {
    const publicKey = await newKey(h);
    const bytes = await txBytes();
    const reply = await h.send(request(2, 'sign', { publicKey, transactionBytes: bytes }));
    expect(h.customer.asked).toEqual([SUMMARY]);
    expect(h.shows).toEqual([{ message: { octapSigner: 1, id: 2, type: 'show' }, targetOrigin: SHOP }]);
    expect(reply).toMatchObject({ ok: true, id: 2 });
    const signer = await verifyTransactionSignature(fromBase64(bytes), reply!.signature as string);
    expect(signer.toSuiPublicKey()).toBe(publicKey);
  });

  it('asks one question at a time, so a double click cannot confirm a second, unread one', async () => {
    const publicKey = await newKey(h);
    const answers: Array<(yes: boolean) => void> = [];
    h.customer.answer = () => new Promise<boolean>((resolve) => answers.push(resolve));
    const first = await txBytes();
    const second = await txBytes();
    // Both in flight at once, as a page calling sign twice would send them.
    void h.send(request(2, 'sign', { publicKey, transactionBytes: first }));
    void h.send(request(3, 'sign', { publicKey, transactionBytes: second }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.customer.asked).toHaveLength(1);
    expect(h.shows.map((s) => s.message.id)).toEqual([2]);

    answers[0]!(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.replies.find((r) => r.message.id === 2)?.message).toMatchObject({ ok: true });
    // Only now is the second asked, with a dialog of its own.
    expect(h.customer.asked).toHaveLength(2);
    expect(h.shows.map((s) => s.message.id)).toEqual([2, 3]);
    expect(h.replies.find((r) => r.message.id === 3)).toBeUndefined();

    answers[1]!(false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.replies.find((r) => r.message.id === 3)?.message).toMatchObject({ ok: false, error: 'declined' });
  });

  it('tells its parent every sign request waits for the customer, the queued one too', async () => {
    const publicKey = await newKey(h);
    h.customer.answer = () => new Promise<boolean>(() => undefined);
    void h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    void h.send(request(3, 'sign', { publicKey, transactionBytes: await txBytes() }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.waits).toEqual([2, 3]);
    expect(h.shows.map((s) => s.message.id)).toEqual([2]);
  });

  it('closes a confirmation the page stopped waiting for, signs nothing for it, and asks the next at once', async () => {
    const publicKey = await newKey(h);
    const answers: Array<(yes: boolean) => void> = [];
    h.customer.answer = () => new Promise<boolean>((resolve) => answers.push(resolve));
    void h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.customer.asked).toHaveLength(1);

    // The SDK gave up on request 2 (its timeout): it says so.
    void h.send(request(9, 'cancel', { target: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.replies.find((r) => r.message.id === 2)?.message).toMatchObject({ ok: false, error: 'cancelled' });
    expect(h.replies.find((r) => r.message.id === 2)?.message).not.toHaveProperty('signature');

    // A later signature is asked straight away, not stuck behind the old question.
    const bytes = await txBytes();
    void h.send(request(3, 'sign', { publicKey, transactionBytes: bytes }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.shows.map((s) => s.message.id)).toEqual([2, 3]);
    answers[1]!(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const signed = h.replies.find((r) => r.message.id === 3)?.message;
    expect(signed).toMatchObject({ ok: true });
    expect((await verifyTransactionSignature(fromBase64(bytes), signed!.signature as string)).toSuiPublicKey()).toBe(
      publicKey,
    );
    // A late answer to the cancelled question changes nothing.
    answers[0]!(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.replies.filter((r) => r.message.id === 2)).toHaveLength(1);
  });

  it('skips a queued request the page stopped waiting for: never shown, never signed', async () => {
    const publicKey = await newKey(h);
    const answers: Array<(yes: boolean) => void> = [];
    h.customer.answer = () => new Promise<boolean>((resolve) => answers.push(resolve));
    void h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    void h.send(request(3, 'sign', { publicKey, transactionBytes: await txBytes() }));
    await new Promise((resolve) => setTimeout(resolve, 100));

    void h.send(request(9, 'cancel', { target: 3 }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    answers[0]!(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.replies.find((r) => r.message.id === 2)?.message).toMatchObject({ ok: true });
    expect(h.replies.find((r) => r.message.id === 3)?.message).toMatchObject({ ok: false, error: 'cancelled' });
    expect(h.customer.asked).toHaveLength(1);
    expect(h.shows.map((s) => s.message.id)).toEqual([2]);
  });

  it('ignores a cancel for a request it does not hold', async () => {
    expect(await h.send(request(9, 'cancel', { target: 42 }))).toMatchObject({ ok: true });
  });

  it('asks the next question even when the previous one failed', async () => {
    const publicKey = await newKey(h);
    let calls = 0;
    h.customer.answer = async () => {
      calls += 1;
      if (calls === 1) throw new Error('the page went away');
      return true;
    };
    const failed = await h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    expect(failed).toMatchObject({ ok: false });
    const next = await h.send(request(3, 'sign', { publicKey, transactionBytes: await txBytes() }));
    expect(next).toMatchObject({ ok: true });
  });

  it('signs nothing when the customer cancels, says so, and tells Core so the hold goes back now', async () => {
    const publicKey = await newKey(h);
    h.customer.confirms = false;
    const transactionBytes = await txBytes();
    const reply = await h.send(request(2, 'sign', { publicKey, transactionBytes }));
    expect(reply).toEqual({
      octapSigner: 1,
      id: 2,
      ok: false,
      error: 'declined',
      message: 'You cancelled. Nothing was signed.',
    });
    expect(h.customer.asked).toHaveLength(1);
    expect(h.declines).toEqual([{ organizationId: ORG, transactionBytes, credentials: 'omit' }]);
  });

  it('still answers the page when Core cannot be told of the Cancel', async () => {
    const publicKey = await newKey(h);
    h.customer.confirms = false;
    h.declineFails = true;
    const reply = await h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    expect(reply).toMatchObject({ ok: false, error: 'declined' });
  });

  it('never asks the customer about a transaction Core refuses', async () => {
    const publicKey = await newKey(h);
    h.approve.ok = false;
    await h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    expect(h.customer.asked).toEqual([]);
    expect(h.shows).toEqual([]);
  });

  it.each([
    ['no summary', undefined],
    ['an unknown kind', { ...SUMMARY, kind: 'TRANSFER' }],
    ['points that are not a number', { ...SUMMARY, pointsAmount: '1500' }],
    ['a claim that names no voucher', { ...SUMMARY, kind: 'VOUCHER_CLAIM', vouchers: [] }],
    ['a use that names no voucher', { ...SUMMARY, kind: 'VOUCHER_USE', pointsAmount: 0, vouchers: [] }],
  ])('signs nothing when Core gives %s to show', async (_case, summary) => {
    const publicKey = await newKey(h);
    h.approve.summary = summary;
    const reply = await h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    expect(reply).toMatchObject({ ok: false, error: 'unavailable' });
    expect(reply).not.toHaveProperty('signature');
    expect(h.customer.asked).toEqual([]);
    expect(h.shows).toEqual([]);
  });

  it('signs nothing when it has no page to ask the customer on', async () => {
    const frame = start({ noConfirm: true });
    const publicKey = await newKey(frame);
    const reply = await frame.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    expect(reply).toMatchObject({ ok: false, error: 'unavailable' });
    expect(reply).not.toHaveProperty('signature');
    expect(frame.shows).toEqual([]);
  });

  it('signs nothing Core refuses, and says why', async () => {
    const publicKey = await newKey(h);
    h.approve.ok = false;
    const reply = await h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    expect(reply).toEqual({
      octapSigner: 1,
      id: 2,
      ok: false,
      error: 'refused',
      message: 'OctaP did not prepare this transaction for this store.',
    });
  });

  it('ignores websites it was not opened for, look-alikes and empty origins', async () => {
    for (const origin of [
      'https://evil.example',
      'https://shop.example.evil.com',
      'http://shop.example',
      'https://shop.example:8443',
      'null',
    ]) {
      expect(await h.send(request(1, 'createKey'), origin)).toBeUndefined();
    }
    expect(h.replies.filter((reply) => reply.message.type !== 'ready')).toEqual([]);
  });

  it('ignores a frame nested inside the page, or any window other than its parent', async () => {
    const child = { postMessage: vi.fn() };
    expect(await h.send(request(1, 'createKey'), SHOP, child)).toBeUndefined();
    expect(child.postMessage).not.toHaveBeenCalled();
  });

  it('does nothing when opened as a page of its own', async () => {
    const top = start({ topLevel: true });
    expect(top.replies).toEqual([]);
    expect(await top.send(request(1, 'createKey'), SHOP)).toBeUndefined();
  });

  it('ignores messages that are not its protocol', async () => {
    for (const data of [
      null,
      'createKey',
      { id: 1, type: 'createKey' },
      { octapSigner: 2, id: 1, type: 'createKey' },
      { octapSigner: 1, type: 'createKey' },
    ])
      expect(await h.send(data)).toBeUndefined();
  });

  it('answers an unknown request with an error, and never exports a key on request', async () => {
    for (const type of ['exportKey', 'getSecret', 'privateKey'])
      expect(await h.send(request(1, type))).toEqual({ octapSigner: 1, id: 1, ok: false, error: 'unsupported' });
  });

  it('answers the website that asked, by its exact origin', async () => {
    await newKey(h);
    expect(h.replies.at(-1)!.targetOrigin).toBe(SHOP);
    await h.send(request(2, 'createKey'), 'http://localhost:3000');
    expect(h.replies.at(-1)!.targetOrigin).toBe('http://localhost:3000');
  });

  it('forgets a key on sign-out, and cannot sign with it afterwards', async () => {
    const publicKey = await newKey(h);
    expect(await h.send(request(2, 'forget', { publicKey }))).toEqual({ octapSigner: 1, id: 2, ok: true });
    const reply = await h.send(request(3, 'sign', { publicKey, transactionBytes: await txBytes() }));
    expect(reply).toMatchObject({ ok: false, error: 'no-key' });
    expect(h.approvals).toEqual([]);
  });

  it('cannot sign with a key it never made', async () => {
    const reply = await h.send(
      request(1, 'sign', {
        publicKey: 'AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        transactionBytes: await txBytes(),
      }),
    );
    expect(reply).toMatchObject({ ok: false, error: 'no-key' });
  });

  it("drops a key at the end of its session, and an unused one after a sign-in's time", async () => {
    const used = await newKey(h);
    const unused = await newKey(h);
    const end = Date.UTC(2026, 11, 9, 20);
    await h.send(request(2, 'activate', { publicKey: used, expiresAt: end }));
    h.setNow(Date.UTC(2026, 11, 9, 8) + PENDING_KEY_MS + 1);
    expect(await h.send(request(3, 'sign', { publicKey: unused, transactionBytes: await txBytes() }))).toMatchObject({
      error: 'no-key',
    });
    expect(await h.send(request(4, 'sign', { publicKey: used, transactionBytes: await txBytes() }))).toMatchObject({
      ok: true,
    });
    h.setNow(end);
    expect(await h.send(request(5, 'sign', { publicKey: used, transactionBytes: await txBytes() }))).toMatchObject({
      error: 'no-key',
    });
  });

  it('refuses a session longer than a key may live', async () => {
    const publicKey = await newKey(h);
    const reply = await h.send(
      request(2, 'activate', { publicKey, expiresAt: Date.UTC(2026, 11, 9, 8) + MAX_KEY_LIFE_MS + 1 }),
    );
    expect(reply).toMatchObject({ ok: false, error: 'invalid' });
  });

  it("keeps each organization's keys apart, even in one browser store", async () => {
    const shared = new Map<string, unknown>();
    const store = {
      get: async (key: string) => shared.get(key) as never,
      set: async (key: string, value: unknown) => void shared.set(key, value),
      delete: async (key: string) => void shared.delete(key),
      keys: async () => [...shared.keys()],
    };
    const a = start({ store });
    const b = start({ store, organizationId: '22222222-2222-4222-8222-222222222222' });
    const publicKey = await newKey(a);
    expect(await b.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }))).toMatchObject({
      error: 'no-key',
    });
    // Nothing kept in the store can be exported.
    for (const value of shared.values()) {
      const key = (value as { privateKey: CryptoKey }).privateKey;
      expect(key.extractable).toBe(false);
    }
  });

  it('never puts a key object in any answer', async () => {
    const publicKey = await newKey(h);
    await h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    for (const { message } of h.replies)
      for (const value of Object.values(message)) expect(value instanceof CryptoKey).toBe(false);
  });
});

/** Just enough IndexedDB for the frame: one database of one object store, answering on a later tick. */
function fakeIndexedDb(options: { failOpen?: boolean } = {}) {
  const data = new Map<string, unknown>();
  const request = <T>(run: () => T) => {
    const req: { result?: T; onsuccess?: () => void } = {};
    setTimeout(() => {
      req.result = run();
      req.onsuccess?.();
    });
    return req;
  };
  const objectStore = {
    get: (key: string) => request(() => data.get(key)),
    put: (value: unknown, key: string) => request(() => void data.set(key, value)),
    delete: (key: string) => request(() => void data.delete(key)),
    getAllKeys: () => request(() => [...data.keys()]),
  };
  return {
    data,
    open: () => {
      const open: {
        result?: unknown;
        error?: unknown;
        onupgradeneeded?: () => void;
        onsuccess?: () => void;
        onerror?: () => void;
      } = {};
      setTimeout(() => {
        if (options.failOpen) {
          open.error = new Error('blocked');
          open.onerror?.();
          return;
        }
        open.result = { createObjectStore: () => objectStore, transaction: () => ({ objectStore: () => objectStore }) };
        open.onupgradeneeded?.();
        open.onsuccess?.();
      });
      return open;
    },
  };
}

describe('the signing frame, several transactions with one confirmation', () => {
  const USE = {
    kind: 'VOUCHER_USE',
    organizationName: 'Thread & Co.',
    pointsAmount: 0,
    vouchers: [{ title: '10% off', code: 'WIN10' }],
  };
  const ORDER = { currency: 'VND', subtotal: 898000, total: 708200 };
  let h: Harness;
  let publicKey: string;
  beforeEach(async () => {
    h = start();
    publicKey = await newKey(h);
  });

  it('asks once about every transaction and the order, and signs each on that one yes', async () => {
    h.approve.summaries = [SUMMARY, USE];
    const points = await txBytes();
    const voucher = await txBytes();
    const reply = await h.send(
      request(2, 'signMany', { publicKey, transactionBytes: [points, voucher], order: ORDER }),
    );
    expect(h.customer.asked).toEqual([{ summaries: [SUMMARY, USE], order: ORDER }]);
    expect(h.shows).toHaveLength(1);
    expect(h.approvals).toHaveLength(2);
    const signatures = reply!.signatures as string[];
    expect(signatures).toHaveLength(2);
    for (const [i, bytes] of [points, voucher].entries())
      expect((await verifyTransactionSignature(fromBase64(bytes), signatures[i]!)).toSuiPublicKey()).toBe(publicKey);
  });

  it('signs none of them when the customer cancels', async () => {
    h.customer.confirms = false;
    const reply = await h.send(
      request(2, 'signMany', { publicKey, transactionBytes: [await txBytes(), await txBytes()] }),
    );
    expect(reply).toMatchObject({ ok: false, error: 'declined' });
    expect(reply!.signatures).toBeUndefined();
    // One Cancel gives back every hold in the box.
    expect(h.declines).toHaveLength(2);
  });

  it('asks nothing and signs nothing when Core refuses any one of them', async () => {
    h.approve.refuse = [2];
    const reply = await h.send(
      request(2, 'signMany', { publicKey, transactionBytes: [await txBytes(), await txBytes()] }),
    );
    expect(reply).toMatchObject({ ok: false, error: 'refused' });
    expect(h.customer.asked).toEqual([]);
    expect(h.shows).toEqual([]);
  });

  it('asks nothing when Core cannot describe any one of them', async () => {
    h.approve.summaries = [SUMMARY, { kind: 'VOUCHER_USE', organizationName: '', pointsAmount: 0, vouchers: [] }];
    const reply = await h.send(
      request(2, 'signMany', { publicKey, transactionBytes: [await txBytes(), await txBytes()] }),
    );
    expect(reply).toMatchObject({ ok: false, error: 'unavailable' });
    expect(h.customer.asked).toEqual([]);
  });

  it.each([
    ['none', []],
    ['too many', ['a', 'b', 'c', 'd', 'e', 'f']],
    ['the same one twice', ['a', 'a']],
    ['not text', ['a', 1]],
    ['not a list', 'a'],
  ])('refuses a request with %s', async (_case, transactionBytes) => {
    const reply = await h.send(request(2, 'signMany', { publicKey, transactionBytes }));
    expect(reply).toMatchObject({ ok: false, error: 'invalid' });
    expect(h.approvals).toEqual([]);
  });

  it.each([
    ['a lower-case currency', { ...ORDER, currency: 'vnd' }],
    ['a total above the subtotal', { ...ORDER, total: 900000 }],
    ['a negative amount', { ...ORDER, total: -1 }],
    ['a fraction', { ...ORDER, subtotal: 1.5 }],
    ['text for a number', { ...ORDER, total: '0' }],
  ])('leaves out an order with %s', async (_case, order) => {
    await h.send(request(2, 'signMany', { publicKey, transactionBytes: [await txBytes()], order }));
    expect(h.customer.asked).toEqual([SUMMARY]);
  });

  it('never shows a box the page stopped waiting for while Core was still approving', async () => {
    let release: () => void = () => undefined;
    h.approve.gate = new Promise<void>((resolve) => (release = resolve));
    void h.send(request(2, 'signMany', { publicKey, transactionBytes: [await txBytes(), await txBytes()] }));
    for (let i = 0; i < 50 && h.approvals.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    void h.send(request(9, 'cancel', { target: 2 }));
    release();
    expect(await replyTo(h, 2)).toMatchObject({ ok: false, error: 'cancelled' });
    expect(h.customer.asked).toEqual([]);
    expect(h.shows).toEqual([]);
    expect(h.approvals).toHaveLength(1);
    // the next signature is asked at once, not stuck behind it
    h.approve.gate = undefined;
    expect(await h.send(request(3, 'sign', { publicKey, transactionBytes: await txBytes() }))).toMatchObject({
      ok: true,
    });
  });

  it('closes the one confirmation when the page stops waiting, and signs none', async () => {
    h.customer.answer = () => new Promise<boolean>(() => undefined);
    void h.send(request(2, 'signMany', { publicKey, transactionBytes: [await txBytes(), await txBytes()] }));
    for (let i = 0; i < 50 && h.shows.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    void h.send(request(9, 'cancel', { target: 2 }));
    expect(await replyTo(h, 2)).toMatchObject({ ok: false, error: 'cancelled' });
  });
});

describe("the signing frame's storage and failures", () => {
  it('keeps keys in IndexedDB, so a reloaded frame still signs with them', async () => {
    const db = fakeIndexedDb();
    const first = start({ indexedDB: db as unknown as IDBFactory });
    const publicKey = await newKey(first);
    expect([...db.data.keys()]).toEqual([`${ORG}:${publicKey}`]);
    const reloaded = start({ indexedDB: db as unknown as IDBFactory });
    expect(await reloaded.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }))).toMatchObject({
      ok: true,
    });
    await reloaded.send(request(3, 'forget', { publicKey }));
    expect(db.data.size).toBe(0);
  });

  it('keeps keys in memory when the browser refuses IndexedDB, never in the page', async () => {
    const h = start({ indexedDB: fakeIndexedDb({ failOpen: true }) as unknown as IDBFactory });
    const publicKey = await newKey(h);
    expect(await h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }))).toMatchObject({
      ok: true,
    });
  });

  it('reports Core failing or unreachable, without signing', async () => {
    const h = start();
    const publicKey = await newKey(h);
    for (const failWith of [503, 'network'] as const) {
      h.approve.failWith = failWith;
      expect(await h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }))).toEqual({
        octapSigner: 1,
        id: 2,
        ok: false,
        error: 'unavailable',
        message: 'OctaP could not be reached. Try again.',
      });
    }
  });

  it('refuses a request it cannot act on', async () => {
    const h = start();
    const publicKey = await newKey(h);
    expect(await h.send(request(2, 'sign', { publicKey }))).toMatchObject({ ok: false, error: 'invalid' });
    expect(
      await h.send(request(3, 'activate', { publicKey: 'unknown', expiresAt: Date.UTC(2026, 11, 9, 9) })),
    ).toMatchObject({
      ok: false,
      error: 'no-key',
    });
  });
});

describe("the signing frame's page", () => {
  it('escapes < in its config, so nothing in it can close the script (T6)', () => {
    const html = renderSignerFramePage('nonce-1', {
      organizationId: '11111111-1111-4111-8111-111111111111',
      allowedOrigins: ['https://shop.example/</script><script>alert(1)</script>'],
      approvePath: '/v1/identity/signer/approve',
      declinePath: '/v1/identity/signer/decline',
    });
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(html).toContain('\\u003c/script>');
  });

  it('styles only through its own nonce, and gives the script the page it asks the customer on', () => {
    const html = renderSignerFramePage('nonce-1', {
      organizationId: '11111111-1111-4111-8111-111111111111',
      allowedOrigins: ['https://shop.example'],
      approvePath: '/v1/identity/signer/approve',
      declinePath: '/v1/identity/signer/decline',
    });
    expect(html).toContain('<style nonce="nonce-1">');
    expect(html).toContain('document: window.document');
    expect(html).toContain('language: window.navigator.language');
    const policy = signerFramePolicy('nonce-1', ['https://shop.example']);
    expect(policy).toContain("style-src 'nonce-nonce-1'");
    expect(policy).toContain("default-src 'none'");
  });
});

/**
 * Just enough of a DOM for the frame's confirmation: elements with classes, text, attributes, children
 * and listeners, and a document with a body and key listeners. Events carry `isTrusted`, as a browser's do.
 */
class FakeElement {
  className = '';
  textContent = '';
  id = '';
  type = '';
  disabled = false;
  readonly attributes: Record<string, string> = {};
  readonly children: FakeElement[] = [];
  parent: FakeElement | null = null;
  private readonly listeners: Record<string, Array<(event: { isTrusted: boolean; key?: string }) => void>> = {};
  constructor(
    readonly tag: string,
    private readonly doc: FakeDocument,
  ) {}
  append(...nodes: FakeElement[]) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  addEventListener(type: string, listener: (event: { isTrusted: boolean }) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  focus() {
    this.doc.activeElement = this;
  }
  click(isTrusted = true) {
    for (const listener of this.listeners.click ?? []) listener({ isTrusted });
  }
  /** Every element under this one, depth first. */
  all(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  readonly documentElement = { lang: '' };
  readonly body = new FakeElement('body', this);
  private readonly listeners = new Set<(event: { isTrusted: boolean; key: string }) => void>();
  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  addEventListener(_type: string, listener: (event: { isTrusted: boolean; key: string }) => void) {
    this.listeners.add(listener);
  }
  removeEventListener(_type: string, listener: (event: { isTrusted: boolean; key: string }) => void) {
    this.listeners.delete(listener);
  }
  key(key: string, isTrusted = true) {
    for (const listener of [...this.listeners]) listener({ isTrusted, key });
  }
  /** The confirmation on screen, if any, and its parts. */
  get dialog() {
    const card = this.body.all().find((el) => el.attributes.role === 'dialog');
    if (!card) return null;
    const els = card.all();
    const by = (cls: string) => els.filter((el) => el.className === cls);
    return {
      card,
      title: by('title')[0]?.textContent,
      shop: by('shop')[0]?.textContent,
      rows: by('label').map((label, i) => [label.textContent, by('value')[i]?.textContent]),
      note: by('note')[0]?.textContent,
      brand: by('brand-name')[0]?.textContent,
      order: els
        .filter((el) => el.className.startsWith('order-label'))
        .map((label, i) => [
          label.textContent,
          els.filter((el) => el.className.startsWith('order-value'))[i]?.textContent,
        ]),
      from: by('order-from')[0]?.textContent,
      cancel: by('cancel')[0]!,
      confirm: by('confirm')[0]!,
    };
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The frame's answer to one request, however long the customer takes. */
async function replyTo(h: Harness, id: number) {
  for (let i = 0; i < 400; i++) {
    const found = h.replies.find((r) => r.message.id === id);
    if (found) return found.message;
    await pause(5);
  }
  return undefined;
}

describe("the signing frame's confirmation on its own page", () => {
  const claim = {
    kind: 'VOUCHER_CLAIM',
    organizationName: 'Thread & Co.',
    pointsAmount: 4000,
    vouchers: [{ title: 'Giảm 50k', code: 'GIAM-50K' }],
  };
  const asked = async (h: Harness, doc: FakeDocument, id = 2) => {
    const publicKey = await newKey(h);
    const bytes = await txBytes();
    void h.send(request(id, 'sign', { publicKey, transactionBytes: bytes }));
    for (let i = 0; i < 50 && !doc.dialog; i++) await pause(5);
    return { reply: replyTo(h, id), bytes, publicKey };
  };

  it('shows what Core says, in English, with Confirm held back until its delay has passed', async () => {
    const doc = new FakeDocument();
    const h = start({ document: doc as unknown as Document, language: 'en-US' });
    h.approve.summary = claim;
    const { reply, bytes, publicKey } = await asked(h, doc);
    expect(doc.dialog).toMatchObject({
      title: 'Get this voucher with your points?',
      shop: 'At Thread & Co.',
      rows: [
        ['Voucher', 'Giảm 50k (GIAM-50K)'],
        ['Points spent', '4,000 points'],
      ],
      note: 'Nothing is spent until you confirm.',
    });
    expect(doc.documentElement.lang).toBe('en');
    expect(doc.dialog!.card.attributes['aria-modal']).toBe('true');
    expect(doc.activeElement).toBe(doc.dialog!.cancel);
    // Too early: a click meant for the store's page must not land on it.
    expect(doc.dialog!.confirm.disabled).toBe(true);
    doc.dialog!.confirm.click();
    await pause(20);
    expect(doc.dialog).not.toBeNull();
    await pause(CONFIRM_DELAY_MS);
    // A click the page made up is not the customer's.
    doc.dialog!.confirm.click(false);
    await pause(20);
    expect(doc.dialog).not.toBeNull();
    doc.dialog!.confirm.click();
    const signed = await reply;
    expect(signed).toMatchObject({ ok: true });
    expect((await verifyTransactionSignature(fromBase64(bytes), signed!.signature as string)).toSuiPublicKey()).toBe(
      publicKey,
    );
    expect(doc.dialog).toBeNull();
  });

  it('speaks Vietnamese to a Vietnamese browser', async () => {
    const doc = new FakeDocument();
    const h = start({ document: doc as unknown as Document, language: 'vi-VN' });
    h.approve.summary = claim;
    const { reply } = await asked(h, doc);
    expect(doc.dialog).toMatchObject({
      title: 'Đổi điểm lấy voucher này?',
      shop: 'Tại Thread & Co.',
      rows: [
        ['Voucher', 'Giảm 50k (GIAM-50K)'],
        ['Điểm bị trừ', '4.000 điểm'],
      ],
      note: 'Chưa có gì bị trừ cho tới khi bạn xác nhận.',
    });
    expect(doc.dialog!.cancel.textContent).toBe('Huỷ');
    expect(doc.dialog!.confirm.textContent).toBe('Xác nhận');
    expect(doc.documentElement.lang).toBe('vi');
    doc.dialog!.cancel.click();
    expect(await reply).toMatchObject({ ok: false, error: 'declined' });
  });

  it.each([
    [
      'one voucher used',
      [{ title: 'Free coffee', code: null }],
      'Use this voucher on this order?',
      [['Voucher', 'Free coffee']],
    ],
    [
      'several vouchers used',
      [
        { title: 'Free coffee', code: 'COFFEE' },
        { title: 'Free shipping', code: 'SHIP' },
      ],
      'Use these vouchers on this order?',
      [
        ['Voucher', 'Free coffee (COFFEE)'],
        ['Voucher', 'Free shipping (SHIP)'],
      ],
    ],
  ])('names the vouchers of a use, and no points: %s', async (_case, vouchers, title, rows) => {
    const doc = new FakeDocument();
    const h = start({ document: doc as unknown as Document });
    h.approve.summary = { kind: 'VOUCHER_USE', organizationName: '', pointsAmount: 0, vouchers };
    const { reply } = await asked(h, doc);
    expect(doc.dialog).toMatchObject({ title, shop: undefined, rows });
    doc.key('Escape');
    expect(await reply).toMatchObject({ ok: false, error: 'declined' });
  });

  it('words a points redemption, and a single point', async () => {
    const doc = new FakeDocument();
    const h = start({ document: doc as unknown as Document });
    h.approve.summary = { kind: 'POINTS_REDEMPTION', organizationName: 'Bean Shop', pointsAmount: 1, vouchers: [] };
    const { reply } = await asked(h, doc);
    expect(doc.dialog).toMatchObject({ title: 'Use your points on this order?', rows: [['Points spent', '1 point']] });
    doc.dialog!.cancel.click();
    await reply;
  });

  it("cancels only on the customer's own Escape or click", async () => {
    const doc = new FakeDocument();
    const h = start({ document: doc as unknown as Document });
    const { reply } = await asked(h, doc);
    doc.key('Escape', false);
    doc.key('Enter');
    doc.dialog!.cancel.click(false);
    await pause(20);
    expect(doc.dialog).not.toBeNull();
    doc.key('Escape');
    expect(await reply).toMatchObject({ ok: false, error: 'declined' });
    expect(doc.dialog).toBeNull();
  });

  it('lists everything a checkout signs in one box, with the store order apart and Confirm and pay', async () => {
    const doc = new FakeDocument();
    const h = start({ document: doc as unknown as Document, language: 'en-US' });
    h.approve.summaries = [
      { kind: 'POINTS_REDEMPTION', organizationName: 'Thread & Co.', pointsAmount: 1000, vouchers: [] },
      {
        kind: 'VOUCHER_USE',
        organizationName: 'Thread & Co.',
        pointsAmount: 0,
        vouchers: [{ title: '10% off', code: 'WIN10' }],
      },
    ];
    const publicKey = await newKey(h);
    void h.send(
      request(2, 'signMany', {
        publicKey,
        transactionBytes: [await txBytes(), await txBytes()],
        order: { currency: 'VND', subtotal: 898000, total: 708200 },
      }),
    );
    for (let i = 0; i < 50 && !doc.dialog; i++) await pause(5);
    expect(doc.dialog).toMatchObject({
      title: 'Confirm this order?',
      shop: 'At Thread & Co.',
      rows: [
        ['Voucher', '10% off (WIN10)'],
        ['Points spent', '1,000 points'],
      ],
      order: [
        ['Subtotal', '₫898,000'],
        ['Discounts', '−₫189,800'],
        ['You pay', '₫708,200'],
      ],
      from: 'Amounts from Thread & Co.',
      brand: 'OctaP',
    });
    expect(doc.dialog!.confirm.textContent).toBe('Confirm and pay');
    await pause(CONFIRM_DELAY_MS);
    doc.dialog!.confirm.click();
    const signed = await replyTo(h, 2);
    expect(signed!.signatures).toHaveLength(2);
    expect(doc.dialog).toBeNull();
  });

  it('words a checkout in Vietnamese', async () => {
    const doc = new FakeDocument();
    const h = start({ document: doc as unknown as Document, language: 'vi' });
    h.approve.summary = {
      kind: 'POINTS_REDEMPTION',
      organizationName: 'Thread & Co.',
      pointsAmount: 1000,
      vouchers: [],
    };
    const publicKey = await newKey(h);
    void h.send(
      request(2, 'signMany', {
        publicKey,
        transactionBytes: [await txBytes()],
        order: { currency: 'VND', subtotal: 200000, total: 200000 },
      }),
    );
    for (let i = 0; i < 50 && !doc.dialog; i++) await pause(5);
    expect(doc.dialog).toMatchObject({
      title: 'Xác nhận đơn hàng này?',
      rows: [['Điểm bị trừ', '1.000 điểm']],
      // No discount, no discount line.
      order: [
        ['Tạm tính', '200.000\u00a0₫'],
        ['Bạn trả', '200.000\u00a0₫'],
      ],
      from: 'Số tiền do Thread & Co. cung cấp',
    });
    expect(doc.dialog!.confirm.textContent).toBe('Xác nhận và thanh toán');
    doc.dialog!.cancel.click();
    expect(await replyTo(h, 2)).toMatchObject({ ok: false, error: 'declined' });
  });

  it('takes its confirmation off the page when the page stops waiting', async () => {
    const doc = new FakeDocument();
    const h = start({ document: doc as unknown as Document });
    const { reply } = await asked(h, doc);
    void h.send(request(9, 'cancel', { target: 2 }));
    expect(await reply).toMatchObject({ ok: false, error: 'cancelled' });
    expect(doc.dialog).toBeNull();
  });
});
