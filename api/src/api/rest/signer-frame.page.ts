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
background:rgba(15,23,42,.55);font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#0f172a}
.card{box-sizing:border-box;width:100%;max-width:420px;background:#fff;border-radius:16px;overflow:hidden;
box-shadow:0 24px 60px rgba(15,23,42,.35);animation:rise .18s ease-out}
.head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 20px;background:#0f172a;color:#fff}
.brand{margin:0;display:flex;align-items:center;gap:8px;font-weight:700;letter-spacing:.02em}
.mark{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:6px;
background:#fff;color:#0f172a;font-size:13px;font-weight:800}
.asks{margin:0;font-size:12px;color:#cbd5e1}
.body{padding:20px}
.title{margin:0;font-size:19px;font-weight:650}
.shop{margin:4px 0 0;color:#475569;font-size:14px}
.rows,.order-rows{margin:0;display:grid;grid-template-columns:auto 1fr;gap:8px 16px;font-variant-numeric:tabular-nums}
.rows{margin-top:16px;padding:12px 14px;border:1px solid #e2e8f0;border-radius:12px}
.rows:empty{display:none}
.label,.order-label{color:#334155}
.value,.order-value{margin:0;font-weight:650;text-align:right;overflow-wrap:anywhere}
.order{margin-top:12px;padding:12px 14px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc}
.order-heading{margin:0 0 8px;font-size:11px;font-weight:650;letter-spacing:.06em;text-transform:uppercase;color:#64748b}
.order-total{font-weight:700;color:#0f172a}
.order-from{margin:10px 0 0;padding-top:8px;border-top:1px dashed #cbd5e1;font-size:12px;color:#64748b}
.note{margin:14px 0 0;font-size:13px;color:#64748b}
.actions{margin-top:18px;display:grid;grid-template-columns:1fr 2fr;gap:10px}
button{font:inherit;font-weight:650;border-radius:10px;padding:11px 16px;cursor:pointer;border:1px solid #cbd5e1;background:#fff;color:#0f172a}
.confirm{position:relative;overflow:hidden;background:#0f172a;border-color:#0f172a;color:#fff}
.confirm:disabled{cursor:default}
.confirm:disabled::after{content:"";position:absolute;inset:0;background:rgba(255,255,255,.22);
transform-origin:left;transform:scaleX(0);animation:arm .6s linear forwards}
button:focus-visible{outline:2px solid #2563eb;outline-offset:2px}
@keyframes rise{from{transform:translateY(8px);opacity:0}to{transform:none;opacity:1}}
@keyframes arm{to{transform:scaleX(1)}}
@media (prefers-reduced-motion:reduce){.card,.confirm:disabled::after{animation:none}}`;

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
