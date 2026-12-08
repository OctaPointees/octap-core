import type { ZkLoginSignatureInputs } from '@mysten/sui/zklogin';
import { OctapAuthError } from './errors.js';

/** What Core's sign-in page posts back. Mirrors `CustomerSignInResult` in `@octap/contracts`. */
export interface SignInResult {
  customerToken: string;
  user: { endUserId: string; memberId: string; suiAddress: string };
  signer: { proof: ZkLoginSignatureInputs; maxEpoch: number; expiresAt: number };
}

/** The message type Core's sign-in page posts with. */
const MESSAGE_TYPE = 'octap:sign-in';
const WINDOW_FEATURES = 'popup,width=480,height=640';
/** Core keeps a started sign-in this long. */
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const CLOSED_POLL_MS = 500;
/** The result is posted just before the window closes itself, so wait a moment before calling it canceled. */
const CLOSED_GRACE_MS = 1_000;

/**
 * Opens Core's sign-in page and waits for its result. The page posts only to the origin the
 * organization allowed; here, a message counts only when it comes from that window and from Core's
 * origin (`coreOrigin`). Must run in a click handler, or the browser blocks the window: the window
 * opens at once, and goes to `url` once it is known (the signing key is made first).
 */
export function openSignInPopup(url: Promise<URL>, coreOrigin: string, signal?: AbortSignal): Promise<unknown> {
  if (typeof window === 'undefined' || typeof window.open !== 'function') {
    return Promise.reject(new OctapAuthError('provider-unavailable', 'Sign-in needs a browser.'));
  }
  const popup = window.open('', 'octap-sign-in', WINDOW_FEATURES);
  if (!popup) {
    return Promise.reject(
      new OctapAuthError('popup-blocked', 'The browser blocked the sign-in window. Sign in from a button click.'),
    );
  }

  return new Promise<unknown>((resolve, reject) => {
    let closedSince: number | undefined;
    const finish = (outcome: () => void) => {
      window.removeEventListener('message', onMessage);
      window.clearInterval(poll);
      window.clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      outcome();
    };
    const close = () => {
      try {
        popup.close();
      } catch {
        // Already gone.
      }
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== popup || event.origin !== coreOrigin) return;
      const data = event.data as { type?: unknown; result?: unknown; error?: { status?: unknown; message?: unknown } };
      if (data?.type !== MESSAGE_TYPE) return;
      if (data.error) {
        close();
        const status = typeof data.error.status === 'number' ? data.error.status : undefined;
        const message = typeof data.error.message === 'string' ? data.error.message : 'Sign-in failed.';
        finish(() => reject(new OctapAuthError('api-error', message, { status, body: data.error })));
        return;
      }
      finish(() => resolve(data.result));
    };
    const onAbort = () => {
      close();
      finish(() => reject(new OctapAuthError('aborted', 'Sign-in was aborted.')));
    };
    const poll = window.setInterval(() => {
      if (!popup.closed) return;
      closedSince ??= Date.now();
      if (Date.now() - closedSince >= CLOSED_GRACE_MS) {
        finish(() => reject(new OctapAuthError('sign-in-canceled', 'The sign-in window was closed.')));
      }
    }, CLOSED_POLL_MS);
    const timeout = window.setTimeout(() => {
      close();
      finish(() => reject(new OctapAuthError('timeout', 'Sign-in took too long. Sign in again.')));
    }, SIGN_IN_TIMEOUT_MS);
    window.addEventListener('message', onMessage);
    signal?.addEventListener('abort', onAbort, { once: true });
    url.then(
      (target) => {
        if (!popup.closed) popup.location.replace(target.toString());
      },
      (err: unknown) => {
        close();
        finish(() => reject(err));
      },
    );
  });
}
