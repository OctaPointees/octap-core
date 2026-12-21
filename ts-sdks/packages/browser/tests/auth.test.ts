import { SIGNATURE_SCHEME_TO_FLAG, messageWithIntent } from '@mysten/sui/cryptography';
import { blake2b } from '@noble/hashes/blake2.js';
// The real script of Core's signing frame, so these tests sign exactly as a browser would.
import { signerFrame, type SignerFrameStore } from '../../../../api/src/api/rest/signer-frame.script.js';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { fromBase64, toBase64 } from '@mysten/sui/utils';
import { verifyTransactionSignature } from '@mysten/sui/verify';
import { parseZkLoginSignature } from '@mysten/sui/zklogin';
import type { ClaimVoucherResponse, CustomerSignInResult, FinalizePosRedemptionResponse } from '@octap/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreApi } from '../src/core-api.js';
import {
  DEFAULT_API_BASE_URL,
  OctapAuthError,
  createOctapAuth,
  type FinalizedClaim,
  type SignableClaim,
} from '../src/index.js';
import type { SignInResult } from '../src/sign-in-popup.js';

// The SDK declares its own types so it can publish alone; these keep them honest against Core's.
const _claimFits = (claim: ClaimVoucherResponse): SignableClaim => claim;
const _finalizeFits = (response: FinalizePosRedemptionResponse): FinalizedClaim => response;
const _signInFits = (result: CustomerSignInResult): SignInResult => result;
void _claimFits;
void _finalizeFits;
void _signInFits;

const ORG = 'org-1';
const CORE = 'https://core.test';
const SHOP = 'https://shop.test';
const STORAGE_KEY = `octap.auth.${JSON.stringify([CORE, ORG])}`;
const PROOF = {
  proofPoints: { a: ['1', '2', '3'], b: [['1', '2'], ['3', '4'], ['5', '6']], c: ['1', '2', '3'] }, // prettier-ignore
  issBase64Details: { value: 'wiaXNzIjoiaHR0cHM6Ly9hY2NvdW50cy5nb29nbGUuY29tIiw', indexMod4: 1 },
  headerBase64: 'eyJhbGciOiJSUzI1NiJ9',
  addressSeed: '123456789',
};

function jwt(payload: Record<string, unknown>) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.sig`;
}
const customerToken = (overrides: Record<string, unknown> = {}) =>
  jwt({ aud: ORG, sub: 'eu-1', exp: Math.floor(Date.now() / 1000) + 3600, ...overrides });

const CUSTOMER_ADDRESS = Ed25519Keypair.generate().getPublicKey().toSuiAddress();

const result = (overrides: Partial<SignInResult> = {}): SignInResult => ({
  customerToken: customerToken(),
  user: { endUserId: 'eu-1', memberId: 'member-1', suiAddress: CUSTOMER_ADDRESS },
  signer: { proof: PROOF, maxEpoch: 5, expiresAt: Date.now() + 86_400_000 },
  ...overrides,
});

/** Sponsored-shaped transaction bytes, built offline with every field a client would have looked up. */
async function transactionBytes(sender = CUSTOMER_ADDRESS) {
  const tx = new Transaction();
  tx.setSender(sender);
  tx.setGasOwner(Ed25519Keypair.generate().getPublicKey().toSuiAddress());
  tx.setGasPrice(1000);
  tx.setGasBudget(10_000_000);
  tx.setGasPayment([
    { objectId: '0x'.padEnd(66, 'a'), version: 1, digest: 'CUvFvvP4PJ1LXkCBDdxQdHsPa4dPTAvX4NLFBkNGMPGs' },
  ]);
  return toBase64(await tx.build());
}

interface CoreCall {
  path: string;
  body: Record<string, unknown>;
}

/** A Core double for the finalize routes, answering with real `Response` objects. */
function fakeCore(overrides: Record<string, () => Response | Promise<Response>> = {}) {
  const calls: CoreCall[] = [];
  const routes: Record<string, () => Response | Promise<Response>> = {
    '/v1/rewards/vouchers/use/finalize': () =>
      Response.json({ voucherOwnershipId: 'own-1', status: 'REDEEMED', blockchainDigest: 'DIGEST' }),
    '/v1/credits/redeem/finalize': () =>
      Response.json({
        transactionId: 'tx-1',
        organizationEndUserId: 'member-1',
        pointsRedeemed: 25,
        newBalance: 75,
        status: 'CONFIRMED',
        blockchainDigest: 'DIGEST',
      }),
    ...overrides,
  };
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace(CORE, '');
    calls.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const route = routes[path];
    if (!route) throw new Error(`Unexpected request to ${path}`);
    return route();
  });
  return { calls, fetch: fetchFn as unknown as typeof fetch };
}

interface FakePopup {
  url: URL;
  closed: boolean;
  close: () => void;
  location: { replace: (url: string) => void };
}

/** The browser's storage for Core's frame: it outlives a reload of the store's page, as IndexedDB does. */
function frameStore() {
  const keys = new Map<string, unknown>();
  const store: SignerFrameStore & { keys(): Promise<string[]>; held: Map<string, unknown> } = {
    held: keys,
    get: async (key) => keys.get(key) as never,
    set: async (key, value) => void keys.set(key, value),
    delete: async (key) => void keys.delete(key),
    keys: async () => [...keys.keys()],
  };
  return store;
}

interface FakeFrameElement {
  src: string;
  title: string;
  tabIndex: number;
  style: Record<string, string>;
  attributes: Record<string, string>;
  focused: boolean;
  contentWindow: unknown;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  focus(): void;
  remove(): void;
}

/** What the fake Core says each transaction does. */
const SUMMARY = {
  kind: 'VOUCHER_CLAIM',
  organizationName: 'Thread & Co.',
  pointsAmount: 3000,
  vouchers: [{ title: '30,000 VND off orders from 150,000 VND', code: 'SGN30K' }],
} as const;

/**
 * A browser window that records the popups it opens and lets the test post messages from them. Its
 * document mounts Core's signing frame for real, with a fake Core that approves (or refuses) each
 * signature.
 */
function installBrowser() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const popups: FakePopup[] = [];
  const frames: Array<{ src: URL; removed: boolean; element: FakeFrameElement }> = [];
  const keys = frameStore();
  const sdkWindow: Record<string, unknown> = {};
  const last = (): FakePopup => popups.at(-1)!;
  /** A message from a window, as `postMessage` would deliver it. */
  /**
   * A message from a window, as a browser delivers it: each listener in turn, with the microtasks the
   * one before it queued run in between (so an `await` it released continues before the next listener).
   */
  const post = (data: unknown, { source = last() as unknown, origin = CORE } = {}): void => {
    const event = { data, source, origin } as MessageEvent;
    const queue = [...listeners];
    const next = () => {
      const listener = queue.shift();
      if (!listener) return;
      listener(event);
      queueMicrotask(() => queueMicrotask(next));
    };
    next();
  };
  const browser = {
    popups,
    frames,
    keys,
    /** Whether Core approves the frame's signatures, and whether its page loads at all. */
    approve: true,
    /** The customer's answer in the frame's confirmation, and what the frame was asked to show. */
    customerConfirms: true,
    /** When set, the customer answers through it instead (a pending promise = still reading). */
    answer: undefined as undefined | (() => Promise<boolean>),
    confirmations: [] as unknown[],
    frameLoads: true,
    approvals: [] as Array<Record<string, unknown>>,
    blockPopups: false,
    get last() {
      return last();
    },
    post,
    succeed(value: unknown = result()) {
      post({ type: 'octap:sign-in', result: value });
    },
    createElement: undefined as unknown as (tag: string) => unknown,
  };
  const mountFrame = (iframe: FakeFrameElement) => {
    const src = new URL(iframe.src);
    const record = { src, removed: false, element: iframe };
    frames.push(record);
    if (!browser.frameLoads) return record;
    let frameListener: ((event: MessageEvent) => void) | undefined;
    const frameWindow = {
      postMessage: (data: unknown, targetOrigin: string) => {
        if (targetOrigin !== src.origin) return;
        // Delivered later, as postMessage is; not on a timer, which a test may have stopped.
        queueMicrotask(() => frameListener?.({ data, origin: SHOP, source: parentWindow } as MessageEvent));
      },
    };
    const parentWindow = {
      postMessage: (data: unknown, targetOrigin: string) => {
        if (targetOrigin !== SHOP) return;
        queueMicrotask(() => post(data, { source: frameWindow, origin: src.origin }));
      },
    };
    iframe.contentWindow = frameWindow;
    signerFrame(
      {
        organizationId: src.searchParams.get('organizationId')!,
        allowedOrigins: [SHOP],
        approvePath: '/v1/identity/signer/approve',
        declinePath: '/v1/identity/signer/decline',
      },
      {
        self: {
          parent: parentWindow,
          addEventListener: (_type: string, listener: (event: MessageEvent) => void) => (frameListener = listener),
        },
        crypto: globalThis.crypto,
        now: () => Date.now(),
        store: keys,
        confirm: async ({ summaries, order }) => {
          const summary = summaries.length === 1 && !order ? summaries[0] : { summaries, order };
          // The frame asked its parent to show it first: let that message land, then look.
          await new Promise((resolve) => setTimeout(resolve, 0));
          browser.confirmations.push({
            summary,
            frame: { ...record.element.style },
            label: { ...record.element.attributes },
          });
          return browser.answer ? browser.answer() : browser.customerConfirms;
        },
        fetch: (async (_path: string, init: RequestInit) => {
          const body = JSON.parse(String(init.body)) as { transactionBytes: string };
          browser.approvals.push(body);
          if (!browser.approve)
            return Response.json(
              { message: 'OctaP did not prepare this transaction for this store.' },
              { status: 403 },
            );
          const digest = blake2b(messageWithIntent('TransactionData', fromBase64(body.transactionBytes)), {
            dkLen: 32,
          });
          return Response.json({ signingDigest: toBase64(digest), summary: SUMMARY });
        }) as typeof fetch,
      },
    );
    return record;
  };
  const createElement = (tag: string) => {
    if (tag !== 'iframe') return undefined;
    const iframe: FakeFrameElement = {
      src: '',
      title: '',
      tabIndex: 0,
      style: {} as Record<string, string>,
      attributes: {},
      focused: false,
      contentWindow: null as unknown,
      setAttribute: (name: string, value: string) => void (iframe.attributes[name] = value),
      removeAttribute: (name: string) => void delete iframe.attributes[name],
      focus: () => void (iframe.focused = true),
      remove: () => {
        if (record) record.removed = true;
      },
    };
    let record: ReturnType<typeof mountFrame> | undefined;
    return Object.assign(iframe, {
      mount: () => {
        record = mountFrame(iframe);
      },
    });
  };
  browser.createElement = createElement;
  vi.stubGlobal('document', {
    activeElement: null,
    createElement,
    body: { appendChild: (element: { mount?: () => void }) => element.mount?.() },
  });
  Object.assign(sdkWindow, {
    open: vi.fn(() => {
      if (browser.blockPopups) return null;
      const popup: FakePopup = {
        url: undefined as unknown as URL,
        closed: false,
        close: () => {
          popup.closed = true;
        },
        location: {
          replace: (url: string) => {
            popup.url = new URL(url);
          },
        },
      };
      popups.push(popup);
      return popup;
    }),
    addEventListener: (type: string, listener: (event: MessageEvent) => void) => {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener: (type: string, listener: (event: MessageEvent) => void) => {
      if (type === 'message') listeners.delete(listener);
    },
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (timer: number) => clearTimeout(timer),
    setInterval: (...args: Parameters<typeof setInterval>) => setInterval(...args),
    clearInterval: (timer: number) => clearInterval(timer),
  });
  vi.stubGlobal('window', sdkWindow);
  vi.stubGlobal('location', { origin: SHOP });
  return browser;
}

/** Just enough DOM for the rendered button. */
function installDocument() {
  const element = {
    children: [] as Array<{ textContent: string; className?: string; click: () => void }>,
    replaceChildren(...children: Array<{ textContent: string; click: () => void }>) {
      element.children = children;
    },
  };
  const withFrames = globalThis.document as unknown as { createElement?: (tag: string) => unknown; body?: unknown };
  vi.stubGlobal('document', {
    body: withFrames?.body,
    createElement: (tag: string) => {
      if (tag === 'iframe') return withFrames?.createElement?.(tag);
      const handlers: Array<() => void> = [];
      return {
        type: '',
        textContent: '',
        className: undefined as string | undefined,
        addEventListener: (_type: string, handler: () => void) => handlers.push(handler),
        click: () => handlers.forEach((handler) => handler()),
      };
    },
  });
  return element as unknown as HTMLElement & typeof element;
}

function installSessionStorage() {
  const data = new Map<string, string>();
  const storage = {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  vi.stubGlobal('sessionStorage', storage);
  return storage;
}

const authWith = (core: ReturnType<typeof fakeCore>, persistence?: 'session' | 'memory') =>
  createOctapAuth({ apiBaseUrl: `${CORE}/`, organizationId: ORG, fetch: core.fetch, persistence });

/** Runs a whole sign-in. */
async function signIn(auth: ReturnType<typeof authWith>, browser: ReturnType<typeof installBrowser>) {
  const signedIn = auth.signIn();
  browser.succeed();
  return signedIn;
}

/** Real time, even under fake timers: the frame's WebCrypto work finishes on its own clock. */
const realSetTimeout = setTimeout;
/** Waits until the sign-in window has loaded Core's page, i.e. the frame made the key. */
async function untilLoaded(browser: ReturnType<typeof installBrowser>) {
  while (!browser.last?.url) await new Promise((resolve) => realSetTimeout(resolve, 5));
}

const errorFrom = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.fail('expected a rejection'),
    (err: unknown) => err as OctapAuthError,
  );

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('sign-in', () => {
  let browser: ReturnType<typeof installBrowser>;

  beforeEach(() => {
    browser = installBrowser();
    installSessionStorage();
  });

  it("opens Core's page for this organization and origin, sending only the public half of the key", async () => {
    const auth = authWith(fakeCore());
    const signedIn = result();

    const signingIn = auth.signIn();
    browser.succeed(signedIn);
    const user = await signingIn;

    const { url } = browser.last;
    expect(url.origin + url.pathname).toBe(`${CORE}/v1/identity/sign-in`);
    expect(url.searchParams.get('organizationId')).toBe(ORG);
    expect(url.searchParams.get('origin')).toBe(SHOP);
    // A P-256 key (flag 0x02), made in OctaP's frame.
    expect(url.searchParams.get('ephemeralPublicKey')).toMatch(/^Ag[A-Za-z0-9+/]{44}==$/);
    expect(user).toEqual({ endUserId: 'eu-1', memberId: 'member-1', suiAddress: CUSTOMER_ADDRESS });
    expect(auth.currentUser).toEqual(user);
    await expect(auth.getIdToken()).resolves.toBe(signedIn.customerToken);
    expect(browser.last.closed).toBe(false); // Core's page closes itself after posting.
  });

  it("defaults to OctaP's API", async () => {
    const auth = createOctapAuth({ organizationId: ORG });
    void auth.signIn().catch(() => undefined);
    await vi.waitFor(() => expect(browser.last.url?.origin).toBe(new URL(DEFAULT_API_BASE_URL).origin));
    expect(browser.frames[0].src.origin).toBe(new URL(DEFAULT_API_BASE_URL).origin);
  });

  it('needs an organization', () => {
    expect(() => createOctapAuth({} as never)).toThrow(TypeError);
  });

  it('ignores messages from another window, another origin or of another type', async () => {
    const auth = authWith(fakeCore());
    const signingIn = auth.signIn();
    let settled = false;
    void signingIn.then(() => (settled = true));

    browser.post({ type: 'octap:sign-in', result: result() }, { source: {} });
    browser.post({ type: 'octap:sign-in', result: result() }, { origin: 'https://evil.test' });
    browser.post({ type: 'something-else', result: result() });
    await Promise.resolve();
    expect(settled).toBe(false);

    browser.succeed();
    await expect(signingIn).resolves.toMatchObject({ memberId: 'member-1' });
  });

  it('returns the open sign-in to a second call instead of opening another window', async () => {
    const auth = authWith(fakeCore());
    const first = auth.signIn();
    const second = auth.signIn();

    expect(second).toBe(first);
    expect(browser.popups).toHaveLength(1);
    browser.succeed();
    await first;
  });

  it('reports what Core refused, with its status, and closes the window', async () => {
    const auth = authWith(fakeCore());
    const signingIn = auth.signIn();

    browser.post({ type: 'octap:sign-in', error: { status: 403, message: 'This website is not allowed' } });

    await expect(errorFrom(signingIn)).resolves.toMatchObject({
      code: 'api-error',
      status: 403,
      message: 'This website is not allowed',
    });
    expect(browser.last.closed).toBe(true);
    expect(auth.currentUser).toBeNull();
  });

  it('reports a refusal without details as a plain failure', async () => {
    const auth = authWith(fakeCore());
    const signingIn = auth.signIn();

    browser.post({ type: 'octap:sign-in', error: { status: '403', message: 42 } });

    const error = await errorFrom(signingIn);
    expect(error).toMatchObject({ code: 'api-error', message: 'Sign-in failed.' });
    expect(error.status).toBeUndefined();
  });

  it.each([
    ['without a token', { customerToken: undefined }],
    ['without a member', { user: { endUserId: 'eu-1', suiAddress: CUSTOMER_ADDRESS } }],
    ['with an unusable proof', { signer: { proof: {}, maxEpoch: 5, expiresAt: Date.now() + 1000 } }],
  ])('refuses a result %s', async (_name, change) => {
    const auth = authWith(fakeCore());
    const signingIn = auth.signIn();
    browser.succeed({ ...result(), ...change });
    await expect(errorFrom(signingIn)).resolves.toMatchObject({ code: 'invalid-response' });
    expect(auth.currentUser).toBeNull();
  });

  it('reports a blocked window', async () => {
    browser.blockPopups = true;
    await expect(errorFrom(authWith(fakeCore()).signIn())).resolves.toMatchObject({ code: 'popup-blocked' });
  });

  it('needs a browser', async () => {
    vi.stubGlobal('window', undefined);
    await expect(errorFrom(authWith(fakeCore()).signIn())).resolves.toMatchObject({ code: 'provider-unavailable' });
  });

  it('reports a cancellation once the window has stayed closed', async () => {
    vi.useFakeTimers();
    const auth = authWith(fakeCore());
    const signingIn = errorFrom(auth.signIn());

    browser.last.close();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(signingIn).resolves.toMatchObject({ code: 'sign-in-canceled' });
    expect(auth.currentUser).toBeNull();
  });

  it('gives up after ten minutes and closes the window', async () => {
    vi.useFakeTimers();
    const signingIn = errorFrom(authWith(fakeCore()).signIn());
    await untilLoaded(browser);

    await vi.advanceTimersByTimeAsync(10 * 60_000);

    await expect(signingIn).resolves.toMatchObject({ code: 'timeout' });
    expect(browser.last.closed).toBe(true);
  });

  it('stops when the caller aborts', async () => {
    const controller = new AbortController();
    const signingIn = errorFrom(authWith(fakeCore()).signIn({ signal: controller.signal }));
    controller.abort();
    await expect(signingIn).resolves.toMatchObject({ code: 'aborted' });
    expect(browser.last.closed).toBe(true);
  });

  it('notifies listeners with the current state, then on each change, until unsubscribed', async () => {
    const auth = authWith(fakeCore());
    const seen: Array<string | null> = [];
    const stop = auth.onAuthStateChanged((user) => seen.push(user?.memberId ?? null));
    await Promise.resolve();

    await signIn(auth, browser);
    await auth.signOut();
    stop();
    await signIn(auth, browser);

    expect(seen).toEqual([null, 'member-1', null]);
  });

  it('does not call a listener removed before its first notification', async () => {
    const listener = vi.fn();
    authWith(fakeCore()).onAuthStateChanged(listener)();
    await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();
  });

  it('keeps the customer signed out when they sign out while the window is open', async () => {
    const auth = authWith(fakeCore());
    const signingIn = auth.signIn();

    await auth.signOut();
    browser.succeed();

    await expect(errorFrom(signingIn)).resolves.toMatchObject({ code: 'sign-in-canceled' });
    expect(auth.currentUser).toBeNull();
  });

  it('survives a throwing listener: the sign-in stands and other listeners still run', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const auth = authWith(fakeCore());
    const other = vi.fn();
    auth.onAuthStateChanged(() => {
      throw new Error('listener bug');
    });
    auth.onAuthStateChanged(other);
    await Promise.resolve();

    await signIn(auth, browser);

    expect(auth.currentUser).not.toBeNull();
    expect(other).toHaveBeenLastCalledWith(expect.objectContaining({ memberId: 'member-1' }));
    expect(log).toHaveBeenCalled();
  });
});

describe('sign-in button', () => {
  let browser: ReturnType<typeof installBrowser>;
  let element: ReturnType<typeof installDocument>;

  beforeEach(() => {
    browser = installBrowser();
    element = installDocument();
    installSessionStorage();
  });

  it('renders "Sign in with Google" by default', () => {
    authWith(fakeCore()).renderSignInButton(element);
    expect(element.children[0].textContent).toBe('Sign in with Google');
  });

  it('signs in on click, then renders nothing until the customer signs out', async () => {
    const auth = authWith(fakeCore());
    auth.renderSignInButton(element, { label: 'Sign in', className: 'btn' });
    expect(element.children[0]).toMatchObject({ textContent: 'Sign in', className: 'btn' });

    element.children[0].click();
    browser.succeed();
    await vi.waitFor(() => expect(auth.currentUser).not.toBeNull());
    expect(element.children).toEqual([]);

    await auth.signOut();
    expect(element.children[0].textContent).toBe('Sign in');
  });

  it('reports a failed sign-in through onError and stays usable', async () => {
    const onError = vi.fn();
    const auth = authWith(fakeCore());
    auth.renderSignInButton(element, { onError });

    element.children[0].click();
    browser.post({ type: 'octap:sign-in', error: { status: 409, message: 'Not accepting members' } });

    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ status: 409 })));
    expect(element.children).toHaveLength(1);
  });

  it('survives a throwing onError handler', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    browser.blockPopups = true;
    const auth = authWith(fakeCore());
    auth.renderSignInButton(element, {
      onError: () => {
        throw new Error('handler bug');
      },
    });

    element.children[0].click();

    await vi.waitFor(() => expect(log).toHaveBeenCalled());
  });

  it('renders nothing for a customer restored from a reload', async () => {
    await signIn(authWith(fakeCore()), browser);
    const reloaded = authWith(fakeCore());
    reloaded.renderSignInButton(element);
    expect(element.children).toEqual([]);
  });
});

describe('session', () => {
  let browser: ReturnType<typeof installBrowser>;
  let storage: ReturnType<typeof installSessionStorage>;

  beforeEach(() => {
    browser = installBrowser();
    storage = installSessionStorage();
  });

  it('restores across a reload', async () => {
    await signIn(authWith(fakeCore()), browser);

    const reloaded = authWith(fakeCore());

    expect(reloaded.currentUser?.memberId).toBe('member-1');
    expect(await reloaded.getIdToken()).toMatch(/\./);
  });

  it.each([
    ['API URL', { apiBaseUrl: 'https://another.test' }],
    ['organization', { organizationId: 'org-2' }],
  ])('does not restore a session under another %s', async (_name, change) => {
    await signIn(authWith(fakeCore()), browser);
    const other = createOctapAuth({ apiBaseUrl: CORE, organizationId: ORG, fetch: fakeCore().fetch, ...change });
    expect(other.currentUser).toBeNull();
  });

  it('restores the same configuration, however its URL ends', async () => {
    await signIn(authWith(fakeCore()), browser);
    const same = createOctapAuth({ apiBaseUrl: `${CORE}//`, organizationId: ORG, fetch: fakeCore().fetch });
    expect(same.currentUser?.memberId).toBe('member-1');
  });

  it('with memory persistence writes nothing to browser storage and is gone after reload', async () => {
    const auth = authWith(fakeCore(), 'memory');
    await signIn(auth, browser);

    expect(auth.currentUser).not.toBeNull();
    expect(storage.data.size).toBe(0);
    expect(authWith(fakeCore(), 'memory').currentUser).toBeNull();
  });

  it('signs out, clearing storage', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);

    await auth.signOut();

    expect(auth.currentUser).toBeNull();
    expect(storage.data.size).toBe(0);
    await expect(errorFrom(auth.getIdToken())).resolves.toMatchObject({ code: 'not-signed-in' });
  });

  it('drops a stored session past maxEpoch on load', async () => {
    await signIn(authWith(fakeCore()), browser);
    vi.useFakeTimers({ now: Date.now() + 2 * 86_400_000 });

    expect(authWith(fakeCore()).currentUser).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  it('expires a live session past maxEpoch with a typed error', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    vi.useFakeTimers({ now: Date.now() + 2 * 86_400_000 });

    await expect(errorFrom(auth.signTransaction(await transactionBytes()))).resolves.toMatchObject({
      code: 'session-expired',
    });
    expect(auth.currentUser).toBeNull();
  });

  it('signs out on an expired customer token', async () => {
    const auth = authWith(fakeCore());
    const signingIn = auth.signIn();
    browser.succeed(result({ customerToken: customerToken({ exp: Math.floor(Date.now() / 1000) - 1 }) }));
    await signingIn;
    const changes: Array<unknown> = [];
    auth.onAuthStateChanged((user) => changes.push(user));
    await Promise.resolve();

    await expect(errorFrom(auth.getIdToken())).resolves.toMatchObject({ code: 'token-expired' });
    expect(auth.currentUser).toBeNull();
    expect(changes.at(-1)).toBeNull();
  });

  it('returns a token whose expiry it cannot read, leaving the backend to judge it', async () => {
    const auth = authWith(fakeCore());
    const signingIn = auth.signIn();
    browser.succeed(result({ customerToken: 'opaque' }));
    await signingIn;
    await expect(auth.getIdToken()).resolves.toBe('opaque');
  });

  it('notices maxEpoch passing on an open page, with no call to trip it', async () => {
    vi.useFakeTimers();
    const auth = authWith(fakeCore());
    const signingIn = auth.signIn();
    browser.succeed(result({ signer: { proof: PROOF, maxEpoch: 5, expiresAt: Date.now() + 60_000 } }));
    await signingIn;
    const listener = vi.fn();
    auth.onAuthStateChanged(listener);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(listener).toHaveBeenLastCalledWith(null);
  });

  it('refuses a session longer than a key may live (a day of epochs plus one)', async () => {
    const auth = authWith(fakeCore());
    const signingIn = auth.signIn();
    browser.succeed(result({ signer: { proof: PROOF, maxEpoch: 5, expiresAt: Date.now() + 27 * 3_600_000 } }));
    await expect(errorFrom(signingIn)).resolves.toMatchObject({ code: 'signer-unavailable' });
    expect(auth.currentUser).toBeNull();
    await vi.waitFor(() => expect(browser.keys.held.size).toBe(0));
  });

  it('ignores a stored session whose proof is not usable', () => {
    storage.data.set(
      STORAGE_KEY,
      JSON.stringify({
        user: { endUserId: 'e', memberId: 'm', suiAddress: 'a' },
        token: 't',
        signer: { publicKey: 'k', maxEpoch: 1, expiresAt: Date.now() + 1000, proof: {} },
      }),
    );
    expect(authWith(fakeCore()).currentUser).toBeNull();
  });

  it('gives a typed error, not a raw one, for a key the frame does not hold', async () => {
    await signIn(authWith(fakeCore()), browser);
    const stored = JSON.parse(storage.data.get(STORAGE_KEY)!) as { signer: { publicKey: string } };
    stored.signer.publicKey = 'corrupted';
    storage.data.set(STORAGE_KEY, JSON.stringify(stored));

    const reloaded = authWith(fakeCore());

    await expect(errorFrom(reloaded.signTransaction(await transactionBytes()))).resolves.toMatchObject({
      code: 'session-expired',
    });
    expect(reloaded.currentUser).toBeNull();
  });

  it('signs after a reload with the key the frame kept', async () => {
    await signIn(authWith(fakeCore()), browser);
    const reloaded = authWith(fakeCore());
    await expect(reloaded.signTransaction(await transactionBytes())).resolves.toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  it('keeps no signing key in the page: only its public half, the proof and the token', async () => {
    await signIn(authWith(fakeCore()), browser);
    const stored = JSON.parse(storage.data.get(STORAGE_KEY)!) as { signer: Record<string, unknown> };
    expect(Object.keys(stored.signer).sort()).toEqual(['expiresAt', 'maxEpoch', 'proof', 'publicKey']);
    expect(stored.signer.publicKey).toBe(browser.last.url.searchParams.get('ephemeralPublicKey'));
  });

  it('drops the key from the frame on sign-out', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    expect(browser.keys.held.size).toBe(1);
    await auth.signOut();
    await vi.waitFor(() => expect(browser.keys.held.size).toBe(0));
  });

  it('drops the previous key when the customer signs in again', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    const first = auth['session']!.signer.publicKey;
    await signIn(auth, browser);
    await vi.waitFor(() => expect([...browser.keys.held.keys()].some((key) => key.endsWith(first))).toBe(false));
    expect(browser.keys.held.size).toBe(1);
  });

  it.each([
    ['unparseable', 'not json'],
    ['the wrong shape', JSON.stringify({ user: { endUserId: 'x' } })],
  ])('ignores a stored value that is %s', (_name, value) => {
    storage.data.set(STORAGE_KEY, value);
    expect(authWith(fakeCore()).currentUser).toBeNull();
  });

  it('keeps working in memory when browser storage throws', async () => {
    const blocked = () => {
      throw new Error('blocked');
    };
    vi.stubGlobal('sessionStorage', { getItem: blocked, setItem: blocked, removeItem: blocked });
    const auth = authWith(fakeCore());
    await signIn(auth, browser);

    expect(auth.currentUser?.memberId).toBe('member-1');
    await auth.signOut();
    expect(auth.currentUser).toBeNull();
  });

  it('falls back to memory when browser storage is missing or inaccessible', () => {
    vi.stubGlobal('sessionStorage', undefined);
    expect(authWith(fakeCore()).currentUser).toBeNull();
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('denied');
      },
    });
    try {
      expect(authWith(fakeCore()).currentUser).toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: undefined, writable: true });
    }
  });
});

describe('signing', () => {
  let browser: ReturnType<typeof installBrowser>;

  beforeEach(() => {
    browser = installBrowser();
    installSessionStorage();
  });

  it('produces a zkLogin signature whose inner signature verifies over the exact bytes', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    const bytes = await transactionBytes();

    const signature = fromBase64(await auth.signTransaction(bytes));

    expect(signature[0]).toBe(SIGNATURE_SCHEME_TO_FLAG.ZkLogin);
    const parsed = parseZkLoginSignature(signature.slice(1));
    expect(parsed.maxEpoch).toBe('5');
    expect(parsed.inputs.addressSeed).toBe(PROOF.addressSeed);
    const publicKey = await verifyTransactionSignature(fromBase64(bytes), toBase64(parsed.userSignature));
    // The key that signs is the one whose public half opened the sign-in page.
    expect(publicKey.toSuiPublicKey()).toBe(browser.last.url.searchParams.get('ephemeralPublicKey'));
  });

  it('refuses to sign for another account', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    const bytes = await transactionBytes(Ed25519Keypair.generate().getPublicKey().toSuiAddress());

    await expect(errorFrom(auth.signTransaction(bytes))).resolves.toMatchObject({ code: 'wrong-account' });
  });

  it('refuses bytes it cannot read', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    await expect(errorFrom(auth.signTransaction('AAAA'))).resolves.toMatchObject({ code: 'invalid-claim' });
  });

  it('needs a signed-in customer', async () => {
    const auth = authWith(fakeCore());
    await expect(errorFrom(auth.signTransaction('AAAA'))).resolves.toMatchObject({ code: 'not-signed-in' });
  });

  it("answers a sandbox reservation's placeholder without asking OctaP, for a signed-in customer only", async () => {
    // What Core's sandbox reserve returns as `transactionBytes` (OCT-297).
    const placeholder = (marker: unknown) => toBase64(new TextEncoder().encode(JSON.stringify(marker)));
    const sandbox = placeholder({ sandbox: true, digest: 'sandbox_0123abcd' });
    await expect(errorFrom(authWith(fakeCore()).signTransaction(sandbox))).resolves.toMatchObject({
      code: 'not-signed-in',
    });

    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    await expect(auth.signTransaction(sandbox)).resolves.toBe('sandbox');
    expect(browser.approvals).toEqual([]);
    // Anything else that isn't a transaction is still refused.
    for (const marker of [
      { sandbox: false, digest: 'sandbox_0123abcd' },
      { sandbox: true, digest: 'Gx3f…' },
      { sandbox: true },
    ])
      await expect(errorFrom(auth.signTransaction(placeholder(marker)))).resolves.toMatchObject({
        code: 'invalid-claim',
      });
  });

  it('asks Core through the frame, for this organization, before signing', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    const bytes = await transactionBytes();
    await auth.signTransaction(bytes);
    expect(browser.approvals).toEqual([{ organizationId: ORG, transactionBytes: bytes, origin: SHOP }]);
    expect(browser.frames.map((frame) => frame.src.toString())).toEqual([
      `${CORE}/v1/identity/signer?organizationId=${ORG}`,
    ]);
  });

  it("shows OctaP's frame over the page while the customer confirms, and hides it after", async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    await auth.signTransaction(await transactionBytes());
    expect(browser.confirmations).toEqual([
      {
        summary: SUMMARY,
        frame: expect.objectContaining({
          display: 'block',
          position: 'fixed',
          zIndex: '2147483647',
          // Clickable even under a store modal that sets pointer-events: none on body.
          pointerEvents: 'auto',
        }),
        label: expect.not.objectContaining({ 'aria-hidden': 'true' }),
      },
    ]);
    const frame = browser.frames[0]!.element;
    expect(frame.style.display).toBe('none');
    expect(frame.attributes['aria-hidden']).toBe('true');
    expect(frame.tabIndex).toBe(-1);
  });

  it('reports a customer who cancelled, signs nothing, finalizes nothing, and stays signed in', async () => {
    const core = fakeCore();
    const auth = authWith(core);
    await signIn(auth, browser);
    browser.customerConfirms = false;
    await expect(
      errorFrom(
        auth.signAndFinalize({ status: 'RESERVED', digest: 'DIGEST', transactionBytes: await transactionBytes() }),
      ),
    ).resolves.toMatchObject({ code: 'signing-declined', message: 'You cancelled. Nothing was signed.' });
    expect(core.calls.filter((call) => call.path.endsWith('/finalize'))).toEqual([]);
    expect(browser.frames[0]!.element.style.display).toBe('none');
    expect(auth.currentUser).not.toBeNull();
  });

  describe('a confirmation that stalls', () => {
    const CONFIRM_TIMEOUT_MS = 5 * 60_000;
    /** Real time passes too: the fake frame answers through microtasks and short timers. */
    const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(done()).toBe(true);
    };
    afterEach(() => vi.useRealTimers());

    it('after a confirmation times out, tells the frame, hides it, and the next signature is asked and signed', async () => {
      const auth = authWith(fakeCore());
      await signIn(auth, browser);
      fakeClock();
      browser.answer = () => new Promise<boolean>(() => undefined);
      const abandoned = errorFrom(auth.signTransaction(await transactionBytes()));
      await until(() => browser.confirmations.length === 1);
      await vi.advanceTimersByTimeAsync(CONFIRM_TIMEOUT_MS + 1);
      // The customer's silence, not an outage.
      await expect(abandoned).resolves.toMatchObject({ code: 'signing-timed-out' });
      expect(browser.frames[0]!.element.style.display).toBe('none');

      browser.answer = async () => true;
      await expect(auth.signTransaction(await transactionBytes())).resolves.toEqual(expect.any(String));
      expect(browser.confirmations).toHaveLength(2);
    });

    it('keeps a queued signature alive past 30 seconds while the customer reads the one before it', async () => {
      const auth = authWith(fakeCore());
      await signIn(auth, browser);
      fakeClock();
      const answers: Array<(yes: boolean) => void> = [];
      browser.answer = () => new Promise<boolean>((resolve) => answers.push(resolve));
      const first = auth.signTransaction(await transactionBytes());
      const second = auth.signTransaction(await transactionBytes());
      await until(() => answers.length === 1);
      await vi.advanceTimersByTimeAsync(45_000);
      answers[0]!(true);
      await expect(first).resolves.toEqual(expect.any(String));
      await until(() => answers.length === 2);
      answers[1]!(true);
      await expect(second).resolves.toEqual(expect.any(String));
    });

    it('fails what is in flight and hides the frame at once when the frame loads again', async () => {
      const auth = authWith(fakeCore());
      await signIn(auth, browser);
      browser.answer = () => new Promise<boolean>(() => undefined);
      const lost = errorFrom(auth.signTransaction(await transactionBytes()));
      await until(() => browser.confirmations.length === 1);
      await until(() => browser.frames[0]!.element.style.display === 'block');
      const frame = browser.frames[0]!;
      browser.post(
        { octapSigner: 1, type: 'ready' },
        { source: frame.element.contentWindow, origin: frame.src.origin },
      );
      await expect(lost).resolves.toMatchObject({ code: 'signer-unavailable' });
      expect(frame.element.style.display).toBe('none');
    });
  });

  it('reports a transaction Core did not prepare for this store, and stays signed in', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    browser.approve = false;
    await expect(errorFrom(auth.signTransaction(await transactionBytes()))).resolves.toMatchObject({
      code: 'signing-refused',
      message: 'OctaP did not prepare this transaction for this store.',
    });
    expect(auth.currentUser).not.toBeNull();
  });
});

describe("OctaP's signing frame", () => {
  let browser: ReturnType<typeof installBrowser>;

  beforeEach(() => {
    browser = installBrowser();
    installSessionStorage();
  });

  it("fails a sign-in when the frame never loads, such as on a website the organization didn't list", async () => {
    vi.useFakeTimers();
    browser.frameLoads = false;
    const auth = authWith(fakeCore());
    const signingIn = errorFrom(auth.signIn());
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(signingIn).resolves.toMatchObject({ code: 'signer-unavailable' });
    expect(browser.last.closed).toBe(true);
    expect(browser.frames[0].removed).toBe(true);
  });

  it('tries the frame again on the next sign-in after it failed to load', async () => {
    vi.useFakeTimers();
    browser.frameLoads = false;
    const auth = authWith(fakeCore());
    const failed = errorFrom(auth.signIn());
    await vi.advanceTimersByTimeAsync(20_000);
    await failed;
    vi.useRealTimers();
    browser.frameLoads = true;
    await expect(signIn(auth, browser)).resolves.toMatchObject({ memberId: 'member-1' });
    expect(browser.frames).toHaveLength(2);
  });

  it('mounts one frame for every sign-in and signature', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    await auth.signTransaction(await transactionBytes());
    await auth.signTransaction(await transactionBytes());
    expect(browser.frames).toHaveLength(1);
  });
});

describe('signAndFinalize', () => {
  const claim = async () => ({ status: 'RESERVED', digest: 'DIGEST', transactionBytes: await transactionBytes() });
  let browser: ReturnType<typeof installBrowser>;

  beforeEach(() => {
    browser = installBrowser();
    installSessionStorage();
  });

  it('posts the digest and signature, and returns the confirmed result', async () => {
    const core = fakeCore();
    const auth = authWith(core);
    await signIn(auth, browser);

    const finalized = await auth.signAndFinalize(await claim());

    expect(finalized).toMatchObject({ status: 'CONFIRMED', newBalance: 75, blockchainDigest: 'DIGEST' });
    const finalize = core.calls.at(-1)!;
    expect(finalize.path).toBe('/v1/credits/redeem/finalize');
    expect(finalize.body).toEqual({ digest: 'DIGEST', signature: expect.any(String) });
  });

  it.each([
    ['a free claim', { status: 'AVAILABLE' }],
    ['a claim without bytes', { status: 'RESERVED', digest: 'D' }],
    ['a claim without a digest', { status: 'RESERVED', transactionBytes: 'AAAA' }],
    ['a null digest', { status: 'RESERVED', digest: null, transactionBytes: 'AAAA' }],
  ])('refuses %s', async (_name, invalid) => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    await expect(errorFrom(auth.signAndFinalize(invalid))).resolves.toMatchObject({ code: 'invalid-claim' });
  });

  it('finalizes a sandbox redemption with its own placeholder, and refuses a mismatched one before calling Core', async () => {
    const placeholder = (digest: string) =>
      toBase64(new TextEncoder().encode(JSON.stringify({ sandbox: true, digest })));
    const core = fakeCore();
    const auth = authWith(core);
    await signIn(auth, browser);

    await auth.signAndFinalize({
      status: 'RESERVED',
      digest: 'sandbox_aa',
      transactionBytes: placeholder('sandbox_aa'),
    });
    expect(core.calls.at(-1)).toMatchObject({
      path: '/v1/credits/redeem/finalize',
      body: { digest: 'sandbox_aa', signature: 'sandbox' },
    });
    expect(browser.approvals).toEqual([]);

    const calls = core.calls.length;
    await expect(
      errorFrom(
        auth.signAndFinalize({ status: 'RESERVED', digest: 'DIGEST', transactionBytes: placeholder('sandbox_aa') }),
      ),
    ).resolves.toMatchObject({ code: 'invalid-claim', message: 'These sandbox bytes belong to another redemption.' });
    await expect(
      errorFrom(auth.signAndFinalizeVoucherUse({ digest: 'sandbox_aa', transactionBytes: placeholder('sandbox_aa') })),
    ).resolves.toMatchObject({
      code: 'invalid-claim',
      message: 'Vouchers cannot be used in the sandbox. Use a live key.',
    });
    expect(core.calls).toHaveLength(calls);
  });

  it('passes through a rate limit, the one failure that proves nothing was attempted', async () => {
    const core = fakeCore({
      '/v1/credits/redeem/finalize': () => Response.json({ message: 'Too many requests' }, { status: 429 }),
    });
    const auth = authWith(core);
    await signIn(auth, browser);

    await expect(errorFrom(auth.signAndFinalize(await claim()))).resolves.toMatchObject({
      code: 'api-error',
      status: 429,
    });
  });

  it.each([
    ['a 400, which Core also uses for an Enoki failure', () => Response.json({ message: 'Enoki' }, { status: 400 })],
    ['a 404, which a repeat of a finished finalize gets', () => Response.json({ message: 'x' }, { status: 404 })],
    ['a 409, still resolving on-chain', () => Response.json({ message: 'being resolved' }, { status: 409 })],
    ['a 5xx', () => new Response('<html>bad gateway</html>', { status: 502 })],
    ['a dropped connection', () => Promise.reject(new TypeError('fetch failed'))],
    ['an unreadable success', () => new Response('ok', { status: 200 })],
  ])('never retries and reports an unknown outcome on %s', async (_name, respond) => {
    const core = fakeCore({ '/v1/credits/redeem/finalize': respond });
    const auth = authWith(core);
    await signIn(auth, browser);

    await expect(errorFrom(auth.signAndFinalize(await claim()))).resolves.toMatchObject({ code: 'outcome-unknown' });
    expect(core.calls.filter((call) => call.path.endsWith('finalize'))).toHaveLength(1);
  });

  it('keeps the long finalize timeout when a caller passes an undefined one', async () => {
    const auth = createOctapAuth({ apiBaseUrl: CORE, organizationId: ORG, timeoutMs: 1, fetch: fakeCore().fetch });
    const ownClaim = await claim();
    await signIn(auth, browser);
    const spy = vi.spyOn(AbortSignal, 'timeout');

    await auth.signAndFinalize(ownClaim, { timeoutMs: undefined });

    expect(spy).toHaveBeenCalledWith(90_000);
  });

  it('reports an unknown outcome when the caller aborts mid-flight', async () => {
    const controller = new AbortController();
    const core = fakeCore({
      '/v1/credits/redeem/finalize': () => {
        controller.abort();
        return Promise.reject(new DOMException('aborted', 'AbortError'));
      },
    });
    const auth = authWith(core);
    await signIn(auth, browser);

    await expect(errorFrom(auth.signAndFinalize(await claim(), { signal: controller.signal }))).resolves.toMatchObject({
      code: 'outcome-unknown',
    });
  });
});

describe('phone number', () => {
  let browser: ReturnType<typeof installBrowser>;

  beforeEach(() => {
    browser = installBrowser();
    installSessionStorage();
  });

  it('sends a code and confirms the number as the signed-in customer', async () => {
    const core = fakeCore({
      '/v1/identity/phone/send': () =>
        Response.json({ phoneNumber: '+84912345678', expiresAt: 'later', resendAfter: 'soon' }),
      '/v1/identity/phone/confirm': () =>
        Response.json({ phoneNumber: '+84912345678', phoneVerifiedAt: '2026-12-05T00:00:00.000Z' }),
    });
    const auth = authWith(core);
    await signIn(auth, browser);
    const token = await auth.getIdToken();

    await expect(auth.sendPhoneCode({ phoneNumber: '0912 345 678', consent: true })).resolves.toMatchObject({
      phoneNumber: '+84912345678',
    });
    await expect(auth.confirmPhone({ phoneNumber: '0912 345 678', code: '123456' })).resolves.toMatchObject({
      phoneVerifiedAt: '2026-12-05T00:00:00.000Z',
    });
    expect(core.calls.slice(-2)).toEqual([
      {
        path: '/v1/identity/phone/send',
        body: { phoneNumber: '0912 345 678', consent: true, customerToken: token },
      },
      {
        path: '/v1/identity/phone/confirm',
        body: { phoneNumber: '0912 345 678', code: '123456', customerToken: token },
      },
    ]);
  });

  it("passes Core's refusal on, and needs a signed-in customer", async () => {
    const core = fakeCore({
      '/v1/identity/phone/send': () =>
        Response.json({ message: 'This phone number belongs to another account.' }, { status: 409 }),
    });
    const auth = authWith(core);
    await expect(errorFrom(auth.sendPhoneCode({ phoneNumber: '0912 345 678', consent: true }))).resolves.toMatchObject({
      code: 'not-signed-in',
    });
    await signIn(auth, browser);
    await expect(errorFrom(auth.sendPhoneCode({ phoneNumber: '0912 345 678', consent: true }))).resolves.toMatchObject({
      code: 'api-error',
      status: 409,
    });
  });
});

describe('signAndFinalizeVoucherUse', () => {
  let browser: ReturnType<typeof installBrowser>;

  beforeEach(() => {
    browser = installBrowser();
    installSessionStorage();
  });

  it('signs the bytes and finalizes through the voucher route', async () => {
    const core = fakeCore();
    const auth = authWith(core);
    await signIn(auth, browser);

    await auth.signAndFinalizeVoucherUse({ digest: 'DIGEST', transactionBytes: await transactionBytes() });

    const finalize = core.calls.at(-1)!;
    expect(finalize.path).toBe('/v1/rewards/vouchers/use/finalize');
    expect(finalize.body).toEqual({ digest: 'DIGEST', signature: expect.any(String) });
  });

  it('refuses a use with nothing to sign', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    await expect(errorFrom(auth.signAndFinalizeVoucherUse({ digest: null }))).resolves.toMatchObject({
      code: 'invalid-claim',
    });
  });
});

describe('signTransactions', () => {
  let browser: ReturnType<typeof installBrowser>;
  const ORDER = { currency: 'VND', subtotal: 898000, total: 708200 };

  beforeEach(() => {
    browser = installBrowser();
    installSessionStorage();
  });

  it('asks once for every transaction and the order, and returns a zkLogin signature for each, in order', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    const all = [await transactionBytes(), await transactionBytes()];

    const signatures = await auth.signTransactions(all, { order: ORDER });

    expect(browser.confirmations).toEqual([
      expect.objectContaining({ summary: { summaries: [SUMMARY, SUMMARY], order: ORDER } }),
    ]);
    expect(browser.approvals.map((approval) => approval.transactionBytes)).toEqual(all);
    expect(signatures).toHaveLength(2);
    for (const [i, bytes] of all.entries()) {
      const parsed = parseZkLoginSignature(fromBase64(signatures[i]!).slice(1));
      const publicKey = await verifyTransactionSignature(fromBase64(bytes), toBase64(parsed.userSignature));
      expect(publicKey.toSuiPublicKey()).toBe(browser.last.url.searchParams.get('ephemeralPublicKey'));
    }
    expect(browser.frames[0]!.element.style.display).toBe('none');
  });

  it('signs none when the customer cancels', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    browser.customerConfirms = false;
    await expect(
      errorFrom(auth.signTransactions([await transactionBytes(), await transactionBytes()])),
    ).resolves.toMatchObject({ code: 'signing-declined' });
  });

  it('refuses none, too many, or the same transaction twice, before asking OctaP', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    const bytes = await transactionBytes();
    for (const list of [[], [bytes, bytes], Array.from({ length: 6 }, (_, i) => `${bytes}${i}`)])
      await expect(errorFrom(auth.signTransactions(list))).resolves.toMatchObject({ code: 'invalid-claim' });
    expect(browser.approvals).toEqual([]);
  });

  it('answers sandbox reservations without OctaP, and refuses sandbox mixed with live', async () => {
    const placeholder = (digest: string) =>
      toBase64(new TextEncoder().encode(JSON.stringify({ sandbox: true, digest })));
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    await expect(auth.signTransactions([placeholder('sandbox_aa')])).resolves.toEqual(['sandbox']);
    await expect(
      errorFrom(auth.signTransactions([placeholder('sandbox_aa'), await transactionBytes()])),
    ).resolves.toMatchObject({ code: 'invalid-claim' });
    expect(browser.approvals).toEqual([]);
  });

  it('refuses a transaction for another account', async () => {
    const auth = authWith(fakeCore());
    await signIn(auth, browser);
    const other = await transactionBytes(Ed25519Keypair.generate().getPublicKey().toSuiAddress());
    await expect(errorFrom(auth.signTransactions([await transactionBytes(), other]))).resolves.toMatchObject({
      code: 'wrong-account',
    });
    expect(browser.approvals).toEqual([]);
  });

  it('finalizes a voucher use it signed through the voucher route', async () => {
    const core = fakeCore();
    const auth = authWith(core);
    await signIn(auth, browser);
    const [signature] = await auth.signTransactions([await transactionBytes()]);

    await auth.finalizeVoucherUse({ digest: 'DIGEST', transactionBytes: 'AAAA' }, signature!);

    const finalize = core.calls.at(-1)!;
    expect(finalize.path).toBe('/v1/rewards/vouchers/use/finalize');
    expect(finalize.body).toEqual({ digest: 'DIGEST', signature });
  });
});

describe('Core errors', () => {
  const api = (respond: () => Response | Promise<Response>, timeoutMs = 1_000) =>
    new CoreApi(CORE, (async () => respond()) as unknown as typeof fetch, timeoutMs);

  it('reads a non-JSON error body once, without a TypeError', async () => {
    const err = await errorFrom(
      api(() => new Response('<html>Bad Gateway</html>', { status: 502, statusText: 'Bad Gateway' })).post('/x', {}),
    );
    expect(err).toBeInstanceOf(OctapAuthError);
    expect(err).toMatchObject({
      code: 'api-error',
      status: 502,
      body: '<html>Bad Gateway</html>',
      message: 'OctaP request failed: 502 Bad Gateway',
    });
  });

  it('uses the message from a JSON error body', async () => {
    await expect(
      errorFrom(api(() => Response.json({ message: 'Too many requests' }, { status: 429 })).post('/x', {})),
    ).resolves.toMatchObject({ code: 'api-error', status: 429, message: 'Too many requests' });
  });

  it('reports a success it cannot read', async () => {
    await expect(errorFrom(api(() => new Response('ok')).post('/x', {}))).resolves.toMatchObject({
      code: 'invalid-response',
    });
  });

  it('reports a network failure', async () => {
    await expect(
      errorFrom(api(() => Promise.reject(new TypeError('fetch failed'))).post('/x', {})),
    ).resolves.toMatchObject({ code: 'network-error', message: expect.stringContaining('fetch failed') });
  });

  it('reports a timeout', async () => {
    const hanging = new CoreApi(
      CORE,
      ((_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })) as unknown as typeof fetch,
      5,
    );
    await expect(errorFrom(hanging.post('/x', {}))).resolves.toMatchObject({ code: 'timeout' });
  });

  it('uses the global fetch by default', async () => {
    installBrowser();
    installSessionStorage();
    const core = fakeCore();
    vi.stubGlobal('fetch', core.fetch);
    const browser = installBrowser();
    const auth = createOctapAuth({ apiBaseUrl: CORE, organizationId: ORG });
    await signIn(auth, browser);
    await auth.signAndFinalizeVoucherUse({ digest: 'DIGEST', transactionBytes: await transactionBytes() });
    expect(core.calls[0].path).toBe('/v1/rewards/vouchers/use/finalize');
  });
});

describe('package boundary', () => {
  it('has no Enoki or Google dependency and no credential option', async () => {
    const { readFile, readdir } = await import('node:fs/promises');
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies)).toEqual(['@mysten/sui']);
    for (const file of await readdir(new URL('../src/', import.meta.url))) {
      const source = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/apiKey|authorization|accounts\.google\.com|googleClientId/i);
    }
  });
});
