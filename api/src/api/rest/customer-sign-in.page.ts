import type { SignInPageView } from '#domain/identity/identity.service.js';

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** JSON inside a `<script>` must not be able to close the tag. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

/** The message type `@octap/browser-sdk` listens for. */
export const SIGN_IN_MESSAGE = 'octap:sign-in';

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { width: min(400px, calc(100vw - 32px)); padding: 28px; border: 1px solid #8884; border-radius: 12px; text-align: center; }
  img { width: 56px; height: 56px; border-radius: 12px; object-fit: cover; }
  h1 { font-size: 20px; margin: 12px 0; }
  p { line-height: 1.5; margin: 0 0 16px; }
  .muted { opacity: 0.75; font-size: 14px; }
  #google { display: flex; justify-content: center; min-height: 44px; }
  [role=alert] { color: #c62828; }
`;

const shell = (body: string, script = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in with OctaP</title>
<style>${STYLE}</style>${script ? '<script src="https://accounts.google.com/gsi/client" async></script>' : ''}</head>
<body><main>${body}</main>${script}</body></html>`;

/** A request that cannot start, such as a page the organization did not allow. Nothing is posted back. */
export function renderSignInError(message: string) {
  return shell(`<h1>Cannot sign in</h1><p role="alert">${escapeHtml(message)}</p>
<p class="muted">Close this window and try again from the store.</p>`);
}

/**
 * Google sign-in for one organization (OCT-394), opened by `@octap/browser-sdk` in a popup. The
 * credential goes to Core only; the result is posted to the opener, and only if the opener's origin
 * is the one the organization allowed (`postMessage`'s target origin), then the window closes.
 */
export function renderSignInPage(view: SignInPageView) {
  const logo = view.organizationLogoUrl
    ? `<img src="${escapeHtml(view.organizationLogoUrl)}" alt="" referrerpolicy="no-referrer">`
    : '';
  return shell(
    `${logo}<h1>Sign in to ${escapeHtml(view.organizationName)}</h1>
<p>Sign in to collect and use your points at <strong>${escapeHtml(new URL(view.origin).host)}</strong>.
Signing in the first time joins its loyalty program.</p>
<div id="google"></div>
<p id="error" role="alert"></p>
<p class="muted">Secured by OctaP. The store never sees your Google sign-in.</p>`,
    `<script id="config" type="application/json">${scriptJson({
      requestId: view.requestId,
      googleClientId: view.googleClientId,
      nonce: view.nonce,
      origin: view.origin,
      type: SIGN_IN_MESSAGE,
    })}</script>
<script>
(() => {
  const config = JSON.parse(document.getElementById('config').textContent);
  const error = document.getElementById('error');
  const reply = (message) => {
    if (window.opener) window.opener.postMessage({ type: config.type, ...message }, config.origin);
  };
  if (!window.opener) {
    error.textContent = 'Open this page from the store\\'s sign-in button.';
    return;
  }
  const complete = async (credential) => {
    error.textContent = '';
    const response = await fetch('/v1/identity/sign-in/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: config.requestId, credential }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data.message || 'Sign-in failed. Close this window and try again.';
      reply({ error: { status: response.status, message } });
      throw new Error(message);
    }
    reply({ result: data });
    window.close();
  };
  const start = () => {
    if (!window.google?.accounts?.id) { setTimeout(start, 100); return; }
    google.accounts.id.initialize({
      client_id: config.googleClientId,
      nonce: config.nonce,
      auto_select: false,
      callback: ({ credential }) => { complete(credential).catch((cause) => { error.textContent = cause.message; }); },
    });
    google.accounts.id.renderButton(document.getElementById('google'), { theme: 'outline', size: 'large', text: 'signin_with' });
  };
  start();
})();
</script>`,
  );
}
