import { OctapAuthError } from './errors.js';

/** A request the frame did not answer in this time is treated as failed. */
const REQUEST_TIMEOUT_MS = 30_000;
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
 */
export class SignerFrame {
  private readonly url: URL;
  private frame?: Promise<FrameWindow>;
  private readonly pending = new Map<number, (reply: SignerReply) => void>();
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
    const data = event.data as ({ octapSigner?: unknown; id?: unknown } & SignerReply) | null;
    if (data?.octapSigner !== 1 || typeof data.id !== 'number') return;
    this.pending.get(data.id)?.(data);
  }

  async request(type: string, payload: Record<string, unknown> = {}): Promise<SignerReply> {
    const frame = await this.mount();
    const id = this.nextId++;
    return new Promise<SignerReply>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(unavailable());
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, (reply) => {
        window.clearTimeout(timer);
        this.pending.delete(id);
        resolve(reply);
      });
      frame.postMessage({ octapSigner: 1, id, type, ...payload }, this.url.origin);
    });
  }
}
