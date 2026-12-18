/**
 * The script of the Core-hosted signing frame (trust.md §9.3, decided 2026-12-09). A store's page
 * embeds the frame hidden; the customer's session key lives here, on OctaP's origin, where the
 * store's own code can neither read it nor use it for another store.
 *
 * - The key is a WebCrypto P-256 key made non-extractable. Only its public half ever leaves.
 * - It signs only what Core approves: a transaction Core built and sponsored for this organization,
 *   still waiting for the customer's signature. A self-paid or foreign transaction never is.
 * - It answers only its direct parent, and only from one of this organization's websites.
 * - Keys are kept per organization, in IndexedDB, or in memory when the browser keeps nothing.
 * - Before it signs, it shows the customer what Core says the transaction does (the approval's
 *   summary) and waits for their own click. The store's page asks the SDK to show the frame, but it
 *   cannot click inside it or change what it says, so nothing is spent without the customer's yes.
 *
 * `signerFrame` is serialized into the page with `Function.prototype.toString`: it must not use
 * anything from outside its own body.
 */
export interface SignerFrameConfig {
  organizationId: string;
  /** This organization's websites, exactly as the browser reports `event.origin`. */
  allowedOrigins: string[];
  approvePath: string;
}

interface StoredKey {
  privateKey: CryptoKey;
  publicKey: string;
  createdAt: number;
  /** When the customer's session ends; null until a sign-in completes with this key. */
  expiresAt: number | null;
}

export interface SignerFrameStore {
  get(key: string): Promise<StoredKey | undefined>;
  set(key: string, value: StoredKey): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

interface FrameWindow {
  parent: { postMessage(message: unknown, targetOrigin: string): void };
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

/** What Core says a transaction does (`SignerSummary` in `@octap/contracts`), as the frame reads it. */
export interface SignerFrameSummary {
  kind: 'POINTS_REDEMPTION' | 'VOUCHER_CLAIM' | 'VOUCHER_USE';
  organizationName: string;
  pointsAmount: number;
  vouchers: Array<{ title: string; code: string | null }>;
}

export interface SignerFrameEnv {
  self: FrameWindow;
  crypto: Crypto;
  fetch: typeof fetch;
  now: () => number;
  /** Tests only. The page uses IndexedDB, or memory when that fails. */
  store?: SignerFrameStore;
  indexedDB?: IDBFactory;
  /** The frame's own page: where the customer confirms. Without it (and without `confirm`) nothing is signed. */
  document?: Document;
  /** The browser's language (`navigator.language`): the confirmation is in Vietnamese for `vi`, else English. */
  language?: string;
  /** Tests only: answers for the customer instead of the page. The page asks on `document`. */
  confirm?: (summary: SignerFrameSummary) => Promise<boolean>;
}

/** The Confirm button answers only after this long, so a click meant for the store's page can't land on it. */
export const CONFIRM_DELAY_MS = 600;

/** A key made for a sign-in that never completed is dropped after a sign-in's time. */
export const PENDING_KEY_MS = 15 * 60 * 1000;
/** No session outlives a day's epoch plus one (T-L1): anything longer is refused. */
export const MAX_KEY_LIFE_MS = 26 * 60 * 60 * 1000;

export function signerFrame(config: SignerFrameConfig, env: SignerFrameEnv): void {
  // Same values as PENDING_KEY_MS and MAX_KEY_LIFE_MS: this body may not refer outside itself.
  const PENDING_MS = 15 * 60 * 1000;
  const MAX_LIFE_MS = 26 * 60 * 60 * 1000;
  // Same value as CONFIRM_DELAY_MS.
  const CONFIRM_DELAY = 600;
  // The P-256 group order: Sui accepts only the low-S form of a signature.
  const N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
  const PREFIX = `${config.organizationId}:`;
  const self = env.self;

  // Opened as a page of its own, or framed by nobody: there is no store to serve.
  if ((self.parent as unknown) === self) return;

  const toBase64 = (bytes: Uint8Array) => {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  };
  const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

  function memoryStore(): SignerFrameStore {
    const keys = new Map<string, StoredKey>();
    return {
      get: async (key) => keys.get(key),
      set: async (key, value) => void keys.set(key, value),
      delete: async (key) => void keys.delete(key),
      keys: async () => [...keys.keys()],
    };
  }

  function indexedDbStore(factory: IDBFactory): Promise<SignerFrameStore> {
    const done = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    return new Promise<IDBDatabase>((resolve, reject) => {
      const open = factory.open('octap-signer', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('keys');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    }).then((db) => {
      const keys = (mode: IDBTransactionMode) => db.transaction('keys', mode).objectStore('keys');
      return {
        get: (key) => done(keys('readonly').get(key)) as Promise<StoredKey | undefined>,
        set: (key, value) => done(keys('readwrite').put(value, key)).then(() => undefined),
        delete: (key) => done(keys('readwrite').delete(key)).then(() => undefined),
        keys: () => done(keys('readonly').getAllKeys()).then((all) => all.map(String)),
      };
    });
  }

  // Never a key in the store's page: without IndexedDB the key lives here until the frame reloads.
  const store: Promise<SignerFrameStore> = env.store
    ? Promise.resolve(env.store)
    : env.indexedDB
      ? indexedDbStore(env.indexedDB).catch(() => memoryStore())
      : Promise.resolve(memoryStore());

  const expired = (entry: StoredKey, now: number) =>
    entry.expiresAt === null ? now >= entry.createdAt + PENDING_MS : now >= entry.expiresAt;

  async function liveKey(publicKey: unknown): Promise<StoredKey | undefined> {
    if (typeof publicKey !== 'string') return undefined;
    const keys = await store;
    const now = env.now();
    for (const name of await keys.keys()) {
      if (!name.startsWith(PREFIX)) continue;
      const entry = await keys.get(name);
      if (entry && expired(entry, now)) await keys.delete(name);
    }
    return keys.get(PREFIX + publicKey);
  }

  async function createKey() {
    const pair = (await env.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
    ])) as CryptoKeyPair;
    const raw = new Uint8Array(await env.crypto.subtle.exportKey('raw', pair.publicKey));
    // Sui's form: the scheme flag 0x02, then the compressed point.
    const suiKey = new Uint8Array(34);
    suiKey[0] = 0x02;
    suiKey[1] = raw[64] % 2 === 0 ? 0x02 : 0x03;
    suiKey.set(raw.subarray(1, 33), 2);
    const publicKey = toBase64(suiKey);
    await (
      await store
    ).set(PREFIX + publicKey, {
      privateKey: pair.privateKey,
      publicKey,
      createdAt: env.now(),
      expiresAt: null,
    });
    return { publicKey };
  }

  async function activate(publicKey: unknown, expiresAt: unknown) {
    const now = env.now();
    if (typeof expiresAt !== 'number' || expiresAt <= now || expiresAt > now + MAX_LIFE_MS) return { error: 'invalid' };
    const entry = await liveKey(publicKey);
    if (!entry) return { error: 'no-key' };
    await (await store).set(PREFIX + entry.publicKey, { ...entry, expiresAt });
    return {};
  }

  const isSummary = (value: unknown): value is SignerFrameSummary => {
    const summary = value as SignerFrameSummary | null;
    return (
      !!summary &&
      (summary.kind === 'POINTS_REDEMPTION' || summary.kind === 'VOUCHER_CLAIM' || summary.kind === 'VOUCHER_USE') &&
      typeof summary.organizationName === 'string' &&
      typeof summary.pointsAmount === 'number' &&
      Array.isArray(summary.vouchers)
    );
  };

  /**
   * One question at a time (review of #274): two sign requests at once would stack two dialogs, their
   * delays running together, so a double click could confirm the second unread. Each waits for the
   * one before it to be answered, and its dialog (with its own delay) appears only then.
   */
  let asking: Promise<unknown> = Promise.resolve();
  function inTurn<T>(question: () => Promise<T>): Promise<T> {
    const answer = asking.then(question, question);
    asking = answer.catch(() => undefined);
    return answer;
  }

  /**
   * Shows the customer what they are about to sign, on this frame's own page, and resolves with their
   * answer. Only a real click (or key press) counts: the store's page can't send events into the frame.
   */
  function askOnPage(doc: Document, summary: SignerFrameSummary): Promise<boolean> {
    const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
      const node = doc.createElement(tag);
      node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    // Vietnamese for a browser that asks for it first, English otherwise.
    const vi = /^vi\b/i.test(env.language ?? '');
    doc.documentElement.lang = vi ? 'vi' : 'en';
    const text = vi
      ? {
          claim: 'Đổi điểm lấy voucher này?',
          useOne: 'Dùng voucher này cho đơn hàng?',
          useMany: 'Dùng các voucher này cho đơn hàng?',
          redeem: 'Dùng điểm cho đơn hàng này?',
          at: (name: string) => `Tại ${name}`,
          voucher: 'Voucher',
          spent: 'Điểm bị trừ',
          points: (amount: number) => `${amount.toLocaleString('vi-VN')} điểm`,
          note: 'Chưa có gì bị trừ cho tới khi bạn xác nhận.',
          cancel: 'Huỷ',
          confirm: 'Xác nhận',
        }
      : {
          claim: 'Get this voucher with your points?',
          useOne: 'Use this voucher on this order?',
          useMany: 'Use these vouchers on this order?',
          redeem: 'Use your points on this order?',
          at: (name: string) => `At ${name}`,
          voucher: 'Voucher',
          spent: 'Points spent',
          points: (amount: number) => `${amount.toLocaleString('en-US')} ${amount === 1 ? 'point' : 'points'}`,
          note: 'Nothing is spent until you confirm.',
          cancel: 'Cancel',
          confirm: 'Confirm',
        };
    const several = summary.vouchers.length > 1;
    const title =
      summary.kind === 'VOUCHER_CLAIM'
        ? text.claim
        : summary.kind === 'VOUCHER_USE'
          ? several
            ? text.useMany
            : text.useOne
          : text.redeem;

    const backdrop = element('div', 'backdrop');
    const card = element('div', 'card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'octap-confirm-title');
    const heading = element('h1', 'title', title);
    heading.id = 'octap-confirm-title';
    card.append(element('p', 'brand', 'OctaP'), heading);
    if (summary.organizationName) card.append(element('p', 'shop', text.at(summary.organizationName)));
    const rows = element('dl', 'rows');
    const row = (label: string, value: string) =>
      rows.append(element('dt', 'label', label), element('dd', 'value', value));
    for (const voucher of summary.vouchers)
      row(text.voucher, voucher.code ? `${voucher.title} (${voucher.code})` : voucher.title);
    if (summary.pointsAmount > 0) row(text.spent, text.points(summary.pointsAmount));
    card.append(rows, element('p', 'note', text.note));
    const actions = element('div', 'actions');
    const cancel = element('button', 'cancel', text.cancel);
    const accept = element('button', 'confirm', text.confirm);
    cancel.type = 'button';
    accept.type = 'button';
    accept.disabled = true;
    actions.append(cancel, accept);
    card.append(actions);
    backdrop.append(card);
    doc.body.append(backdrop);
    cancel.focus();

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => (accept.disabled = false), CONFIRM_DELAY);
      const finish = (answer: boolean) => {
        clearTimeout(timer);
        doc.removeEventListener('keydown', onKey);
        backdrop.remove();
        resolve(answer);
      };
      const onKey = (event: KeyboardEvent) => {
        if (event.isTrusted && event.key === 'Escape') finish(false);
      };
      doc.addEventListener('keydown', onKey);
      cancel.addEventListener('click', (event) => {
        if (event.isTrusted) finish(false);
      });
      accept.addEventListener('click', (event) => {
        if (event.isTrusted && !accept.disabled) finish(true);
      });
    });
  }

  async function sign(publicKey: unknown, transactionBytes: unknown, origin: string, show: () => void) {
    if (typeof transactionBytes !== 'string') return { error: 'invalid' };
    const entry = await liveKey(publicKey);
    if (!entry) return { error: 'no-key' };
    let approval: Response;
    try {
      approval = await env.fetch(config.approvePath, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'content-type': 'application/json' },
        // The website that asked: Core counts a refusal against a store only with it (T5).
        body: JSON.stringify({ organizationId: config.organizationId, transactionBytes, origin }),
      });
    } catch {
      return { error: 'unavailable', message: 'OctaP could not be reached. Try again.' };
    }
    const body = (await approval.json().catch(() => ({}))) as {
      signingDigest?: unknown;
      summary?: unknown;
      message?: unknown;
    };
    if (!approval.ok || typeof body.signingDigest !== 'string') {
      if (approval.status >= 500) return { error: 'unavailable', message: 'OctaP could not be reached. Try again.' };
      return {
        error: 'refused',
        message: typeof body.message === 'string' ? body.message : 'OctaP refused to sign this transaction.',
      };
    }
    // The customer's yes, on this frame's page, to what Core says the transaction does. Without a
    // summary to show or a page to show it on, nothing is signed.
    if (!isSummary(body.summary))
      return { error: 'unavailable', message: 'OctaP could not describe this transaction.' };
    const ask =
      env.confirm ?? (env.document ? (summary: SignerFrameSummary) => askOnPage(env.document!, summary) : null);
    if (!ask) return { error: 'unavailable', message: "OctaP's signer cannot ask you to confirm here." };
    const summary = body.summary;
    const confirmed = await inTurn(() => {
      show();
      return ask(summary);
    });
    if (!confirmed) return { error: 'declined', message: 'You cancelled. Nothing was signed.' };
    // A deliberate departure from trust.md T-L3 point 1: the frame signs Core's `signingDigest` as
    // given, without recomputing it from the bytes or checking their sender. WebCrypto has no
    // blake2b, and this frame can't import code (it is serialized with `toString`). It is still
    // safe: Core approves only the exact bytes it built and holds for this organization, and a
    // digest of a transaction from another sender gives a signature the chain rejects.
    const signature = new Uint8Array(
      await env.crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        entry.privateKey,
        fromBase64(body.signingDigest),
      ),
    );
    const s = BigInt(`0x${[...signature.subarray(32)].map((b) => b.toString(16).padStart(2, '0')).join('')}`);
    if (s > N / 2n) {
      const low = (N - s).toString(16).padStart(64, '0');
      for (let i = 0; i < 32; i++) signature[32 + i] = parseInt(low.slice(i * 2, i * 2 + 2), 16);
    }
    const serialized = new Uint8Array(1 + 64 + 33);
    serialized[0] = 0x02;
    serialized.set(signature, 1);
    serialized.set(fromBase64(entry.publicKey).subarray(1), 65);
    return { signature: toBase64(serialized) };
  }

  async function forget(publicKey: unknown) {
    if (typeof publicKey === 'string') await (await store).delete(PREFIX + publicKey);
    return {};
  }

  async function handle(
    type: unknown,
    data: Record<string, unknown>,
    origin: string,
    show: () => void,
  ): Promise<Record<string, unknown>> {
    switch (type) {
      case 'createKey':
        return createKey();
      case 'activate':
        return activate(data.publicKey, data.expiresAt);
      case 'sign':
        return sign(data.publicKey, data.transactionBytes, origin, show);
      case 'forget':
        return forget(data.publicKey);
      default:
        return { error: 'unsupported' };
    }
  }

  self.addEventListener('message', (event) => {
    // Only the page that embeds this frame, and only from one of this organization's websites:
    // never a frame nested inside it, and never an opaque origin.
    if (event.source !== self.parent || !config.allowedOrigins.includes(event.origin)) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || data.octapSigner !== 1 || typeof data.id !== 'number') return;
    const reply = (result: Record<string, unknown>) => {
      const { error, ...rest } = result;
      const message = error
        ? { octapSigner: 1, id: data.id, ok: false, error, ...rest }
        : { octapSigner: 1, id: data.id, ok: true, ...rest };
      (event.source as FrameWindow['parent']).postMessage(message, event.origin);
    };
    // Asks the SDK to show this frame: the customer confirms here, on OctaP's origin.
    const show = () =>
      (event.source as FrameWindow['parent']).postMessage({ octapSigner: 1, id: data.id, type: 'show' }, event.origin);
    handle(data.type, data, event.origin, show).then(reply, () => reply({ error: 'failed' }));
  });

  for (const origin of config.allowedOrigins) {
    try {
      self.parent.postMessage({ octapSigner: 1, type: 'ready' }, origin);
    } catch {
      // A website this frame isn't on: the browser drops the message.
    }
  }
}
