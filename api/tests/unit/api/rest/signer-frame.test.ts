import { Transaction } from '@mysten/sui/transactions';
import { blake2b } from '@noble/hashes/blake2.js';
import { messageWithIntent } from '@mysten/sui/cryptography';
import { Secp256r1PublicKey } from '@mysten/sui/keypairs/secp256r1';
import { fromBase64, toBase64 } from '@mysten/sui/utils';
import { verifyTransactionSignature } from '@mysten/sui/verify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PENDING_KEY_MS, MAX_KEY_LIFE_MS, signerFrame, type SignerFrameEnv } from '#api/rest/signer-frame.script.js';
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
  approve: { ok: boolean; failWith?: number | 'network'; summary?: unknown };
  /** The customer's answer in the confirmation, and each summary the frame showed. */
  customer: { confirms: boolean; asked: unknown[]; answer?: () => Promise<boolean> };
  /** The `show` requests the frame sent its parent, in order. */
  shows: Array<{ message: Record<string, unknown>; targetOrigin: string }>;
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
  } = {},
): Harness {
  let now = Date.UTC(2026, 11, 9, 8);
  let listener: ((event: { data: unknown; origin: string; source: unknown }) => void) | undefined;
  const replies: Harness['replies'] = [];
  const approvals: unknown[] = [];
  const approve: Harness['approve'] = { ok: true, summary: SUMMARY };
  const customer: Harness['customer'] = { confirms: true, asked: [] };
  const shows: Harness['shows'] = [];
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
    },
    {
      self: frame as never,
      crypto: globalThis.crypto,
      now: () => now,
      store: options.store,
      indexedDB: options.indexedDB,
      ...(options.noConfirm
        ? {}
        : {
            confirm: async (summary: unknown) => {
              customer.asked.push(summary);
              return customer.answer ? customer.answer() : customer.confirms;
            },
          }),
      fetch: (async (path: string, init: RequestInit) => {
        const body = JSON.parse(init.body as string) as { transactionBytes: string };
        approvals.push({ path, ...JSON.parse(init.body as string), credentials: init.credentials });
        if (approve.failWith === 'network') throw new TypeError('Failed to fetch');
        if (approve.failWith) return new Response('{}', { status: approve.failWith });
        if (!approve.ok)
          return new Response(JSON.stringify({ message: 'OctaP did not prepare this transaction for this store.' }), {
            status: 403,
          });
        const digest = blake2b(messageWithIntent('TransactionData', fromBase64(body.transactionBytes)), { dkLen: 32 });
        return new Response(JSON.stringify({ signingDigest: toBase64(digest), summary: approve.summary }), {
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

  it('signs nothing when the customer cancels, and says so', async () => {
    const publicKey = await newKey(h);
    h.customer.confirms = false;
    const reply = await h.send(request(2, 'sign', { publicKey, transactionBytes: await txBytes() }));
    expect(reply).toEqual({
      octapSigner: 1,
      id: 2,
      ok: false,
      error: 'declined',
      message: 'You cancelled. Nothing was signed.',
    });
    expect(h.customer.asked).toHaveLength(1);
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
    });
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(html).toContain('\\u003c/script>');
  });

  it('styles only through its own nonce, and gives the script the page it asks the customer on', () => {
    const html = renderSignerFramePage('nonce-1', {
      organizationId: '11111111-1111-4111-8111-111111111111',
      allowedOrigins: ['https://shop.example'],
      approvePath: '/v1/identity/signer/approve',
    });
    expect(html).toContain('<style nonce="nonce-1">');
    expect(html).toContain('document: window.document');
    expect(html).toContain('language: window.navigator.language');
    const policy = signerFramePolicy('nonce-1', ['https://shop.example']);
    expect(policy).toContain("style-src 'nonce-nonce-1'");
    expect(policy).toContain("default-src 'none'");
  });
});
