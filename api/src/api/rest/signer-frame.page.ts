import { signerFrame, type SignerFrameConfig } from './signer-frame.script.js';

/** JSON inside a `<script>` must not be able to close the tag. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

/**
 * The signing frame's page: one inline script, nothing else. No outside script, style or font, and
 * nothing a user wrote; its CSP admits only this response's script and requests to Core itself.
 */
export function renderSignerFramePage(nonce: string, config: SignerFrameConfig): string {
  // Some browsers throw on `indexedDB` in a third-party frame; the frame then keeps keys in memory.
  const env = `{ self: window, crypto: window.crypto, fetch: window.fetch.bind(window), now: Date.now,
    indexedDB: (function () { try { return window.indexedDB; } catch (e) { return undefined; } })() }`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>OctaP signer</title></head><body>
<script nonce="${nonce}">(${signerFrame.toString()})(${scriptJson(config)}, ${env});</script>
</body></html>`;
}

export function signerFramePolicy(nonce: string, frameOrigins: string[]): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    `frame-ancestors ${frameOrigins.length ? frameOrigins.join(' ') : "'none'"}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}
