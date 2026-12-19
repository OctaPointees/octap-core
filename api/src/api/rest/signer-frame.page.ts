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
    document: window.document, language: window.navigator.language,
    indexedDB: (function () { try { return window.indexedDB; } catch (e) { return undefined; } })() }`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>OctaP signer</title>
<style nonce="${nonce}">${CONFIRM_STYLE}</style></head><body>
<script nonce="${nonce}">(${signerFrame.toString()})(${scriptJson(config)}, ${env});</script>
</body></html>`;
}

/**
 * The confirmation the frame shows before it signs. The page's own canvas stays transparent: the SDK
 * lays the frame over the store's page only while it asks.
 */
const CONFIRM_STYLE = `html,body{margin:0;background:transparent}
.backdrop{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:16px;
background:rgba(15,23,42,.5);font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#0f172a}
.card{box-sizing:border-box;width:100%;max-width:380px;background:#fff;border-radius:14px;padding:20px;
box-shadow:0 20px 50px rgba(15,23,42,.25)}
.brand{margin:0 0 6px;font-size:12px;font-weight:600;letter-spacing:.04em;color:#64748b;text-transform:uppercase}
.title{margin:0;font-size:18px;font-weight:650}
.shop{margin:4px 0 0;color:#475569}
.rows{margin:16px 0 0;display:grid;grid-template-columns:auto 1fr;gap:6px 16px}
.label{color:#64748b}.value{margin:0;font-weight:600;text-align:right;overflow-wrap:anywhere}
.note{margin:14px 0 0;font-size:13px;color:#64748b}
.actions{margin-top:18px;display:flex;gap:10px;justify-content:flex-end}
button{font:inherit;font-weight:600;border-radius:10px;padding:9px 16px;cursor:pointer;border:1px solid #cbd5e1;background:#fff;color:#0f172a}
.confirm{background:#0f172a;border-color:#0f172a;color:#fff}
button:disabled{opacity:.55;cursor:default}
button:focus-visible{outline:2px solid #2563eb;outline-offset:2px}`;

export function signerFramePolicy(nonce: string, frameOrigins: string[]): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    `frame-ancestors ${frameOrigins.length ? frameOrigins.join(' ') : "'none'"}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}
