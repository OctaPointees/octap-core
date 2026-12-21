import { OctapAuthError } from './errors.js';

/** A request the frame did not answer in this time is treated as failed. */
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * Once the frame asks the customer to confirm, they have this long to answer: well inside the 10
 * minutes Core keeps the prepared bytes, so a late Confirm still finds them to finalize.
 */
const CONFIRM_TIMEOUT_MS = 5 * 60_000;
/** The frame's page, loaded from Core, has this long to say it is ready. */
const READY_TIMEOUT_MS = 20_000;

export type SignerReply = { ok: true; [field: string]: unknown } | { ok: false; error: string; message?: string };

interface FrameWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}

const timedOut = () =>
  new OctapAuthError(
    'signing-timed-out',
    "The customer didn't answer OctaP's confirmation in time. Nothing was signed; they can try again.",
  );

const unavailable = () =>
  new OctapAuthError(
    'signer-unavailable',
    "OctaP's signer did not load. This page's origin must be one of the organization's sign-in origins, and its CSP must allow framing OctaP's API.",
  );

/**
 * The customer's signing key lives in a hidden frame on OctaP's origin, never in this page: this
 * page asks the frame to make a key, and to sign. The frame signs only a transaction OctaP prepared
 * for this organization, so a key made here can't be used for another store.
 *
 * Before it signs, the frame shows the customer what the transaction does and waits for them to
 * confirm. It asks for that with a `show` message: the frame is then laid over the whole page until
 * it answers, and hidden again after.
 */
export class SignerFrame {
  private readonly url: URL;
  private frame?: Promise<FrameWindow>;
  private readonly pending = new Map<number, (reply: SignerReply) => void>();
  /** What to do when the frame says where a request stands: `waiting` for the customer, or `show`. */
  private readonly asking = new Map<number, (notice: 'waiting' | 'show') => void>();
  /** How to fail each request still in flight, should the frame start over. */
  private readonly abandon = new Map<number, () => void>();
  /** Requests the customer is being asked about right now: the frame stays shown until none is left. */
  private readonly shown = new Set<number>();
  private iframe?: HTMLIFrameElement;
  private previousFocus: Element | null = null;
  private nextId = 1;

  constructor(apiBaseUrl: string, organizationId: string) {
    this.url = new URL(`${apiBaseUrl}/v1/identity/signer`);
    this.url.searchParams.set('organizationId', organizationId);
  }

  /** Mounts the frame the first time it is needed; a frame that never became ready is tried again. */
  private mount(): Promise<FrameWindow> {
    if (this.frame) return this.frame;
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return Promise.reject(new OctapAuthError('provider-unavailable', 'Signing needs a browser.'));
    }
    const iframe = document.createElement('iframe');
    iframe.src = this.url.toString();
    iframe.title = 'OctaP signer';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    iframe.style.display = 'none';
    this.iframe = iframe;
    const origin = this.url.origin;
    const attempt = new Promise<FrameWindow>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        window.removeEventListener('message', onReady);
        iframe.remove();
        reject(unavailable());
      }, READY_TIMEOUT_MS);
      const onReady = (event: MessageEvent) => {
        if (event.source !== iframe.contentWindow || event.origin !== origin) return;
        const data = event.data as { octapSigner?: unknown; type?: unknown } | null;
        if (data?.octapSigner !== 1 || data.type !== 'ready') return;
        window.clearTimeout(timer);
        window.removeEventListener('message', onReady);
        resolve(event.source as FrameWindow);
      };
      window.addEventListener('message', onReady);
      // This frame's first `ready` mounts it; only a later one means it loaded again.
      const loads = { ready: false };
      window.addEventListener('message', (event) => this.onReply(event, iframe, origin, loads));
      document.body.appendChild(iframe);
    });
    this.frame = attempt;
    attempt.catch(() => {
      if (this.frame === attempt) this.frame = undefined;
    });
    return attempt;
  }

  private onReply(event: MessageEvent, iframe: HTMLIFrameElement, origin: string, loads: { ready: boolean }) {
    if (event.source !== iframe.contentWindow || event.origin !== origin) return;
    const data = event.data as ({ octapSigner?: unknown; id?: unknown; type?: unknown } & SignerReply) | null;
    if (data?.octapSigner !== 1) return;
    // The frame loaded again (navigation, a crash, a reload): everything it held is gone, so nothing
    // in flight will ever be answered. Fail it now and hide the frame, rather than leave the page
    // covered by an empty frame until a timeout.
    if (data.type === 'ready') {
      // The first `ready` is the mount itself. A browser runs the request it unblocks before this
      // listener sees the same message, so failing on it would fail that first request.
      if (!loads.ready) {
        loads.ready = true;
        return;
      }
      for (const fail of [...this.abandon.values()]) fail();
      return;
    }
    if (typeof data.id !== 'number') return;
    if (data.type === 'show' || data.type === 'waiting') {
      this.asking.get(data.id)?.(data.type);
      return;
    }
    this.pending.get(data.id)?.(data);
  }

  /** Lays the frame over the page while the customer confirms; the frame draws its own backdrop. */
  private show() {
    const iframe = this.iframe;
    if (!iframe || iframe.style.display !== 'none') return;
    this.previousFocus = document.activeElement;
    Object.assign(iframe.style, {
      display: 'block',
      position: 'fixed',
      inset: '0',
      width: '100%',
      height: '100%',
      border: '0',
      margin: '0',
      padding: '0',
      background: 'transparent',
      colorScheme: 'light',
      // A store's open modal (Radix, shadcn) sets `pointer-events: none` on `body`; the frame would
      // inherit it, and Confirm and Cancel would do nothing.
      pointerEvents: 'auto',
      zIndex: '2147483647',
    });
    iframe.removeAttribute('aria-hidden');
    iframe.tabIndex = 0;
    iframe.focus();
  }

  private hide() {
    const iframe = this.iframe;
    if (!iframe || this.shown.size > 0) return;
    iframe.style.display = 'none';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    const focus = this.previousFocus as { focus?: () => void } | null;
    this.previousFocus = null;
    focus?.focus?.();
  }

  async request(type: string, payload: Record<string, unknown> = {}): Promise<SignerReply> {
    const frame = await this.mount();
    const id = this.nextId++;
    return new Promise<SignerReply>((resolve, reject) => {
      const settle = () => {
        window.clearTimeout(timer);
        this.pending.delete(id);
        this.asking.delete(id);
        this.abandon.delete(id);
        if (this.shown.delete(id)) this.hide();
      };
      let asked = false;
      const giveUp = () => {
        settle();
        // Tell the frame too, or its question stays open where nobody can answer it and every later
        // signature waits behind it (review of #274). Fire and forget: nothing waits for an answer.
        if (type === 'sign' || type === 'signMany')
          frame.postMessage({ octapSigner: 1, id: this.nextId++, type: 'cancel', target: id }, this.url.origin);
        // Asked and left unanswered is the customer's silence, not an outage.
        reject(asked ? timedOut() : unavailable());
      };
      let timer = window.setTimeout(giveUp, REQUEST_TIMEOUT_MS);
      // The frame waits for the customer (queued or asking): give them time; and on `show`, show it.
      this.asking.set(id, (notice) => {
        asked = true;
        window.clearTimeout(timer);
        timer = window.setTimeout(giveUp, CONFIRM_TIMEOUT_MS);
        if (notice === 'show') {
          this.shown.add(id);
          this.show();
        }
      });
      this.abandon.set(id, () => {
        settle();
        reject(unavailable());
      });
      this.pending.set(id, (reply) => {
        settle();
        resolve(reply);
      });
      frame.postMessage({ octapSigner: 1, id, type, ...payload }, this.url.origin);
    });
  }
}
