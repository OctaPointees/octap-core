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
  /** What to do when the frame says it is asking the customer about a request. */
  private readonly asking = new Map<number, () => void>();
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
      window.addEventListener('message', (event) => this.onReply(event, iframe, origin));
      document.body.appendChild(iframe);
    });
    this.frame = attempt;
    attempt.catch(() => {
      if (this.frame === attempt) this.frame = undefined;
    });
    return attempt;
  }

  private onReply(event: MessageEvent, iframe: HTMLIFrameElement, origin: string) {
    if (event.source !== iframe.contentWindow || event.origin !== origin) return;
    const data = event.data as ({ octapSigner?: unknown; id?: unknown; type?: unknown } & SignerReply) | null;
    if (data?.octapSigner !== 1 || typeof data.id !== 'number') return;
    if (data.type === 'show') {
      this.asking.get(data.id)?.();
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
        this.pending.delete(id);
        this.asking.delete(id);
        if (this.shown.delete(id)) this.hide();
      };
      const giveUp = () => {
        settle();
        reject(unavailable());
      };
      let timer = window.setTimeout(giveUp, REQUEST_TIMEOUT_MS);
      // The frame is asking the customer: give them time, and show it.
      this.asking.set(id, () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(giveUp, CONFIRM_TIMEOUT_MS);
        this.shown.add(id);
        this.show();
      });
      this.pending.set(id, (reply) => {
        window.clearTimeout(timer);
        settle();
        resolve(reply);
      });
      frame.postMessage({ octapSigner: 1, id, type, ...payload }, this.url.origin);
    });
  }
}
