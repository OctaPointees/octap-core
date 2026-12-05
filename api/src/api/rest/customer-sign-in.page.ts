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
  form { display: grid; gap: 10px; text-align: left; margin: 0 0 16px; }
  form[hidden] { display: none; }
  label { display: grid; gap: 4px; font-size: 14px; }
  label.consent { display: flex; gap: 8px; align-items: flex-start; }
  input[type=tel], input[inputmode=numeric] { font: inherit; padding: 10px 12px; border: 1px solid #8888; border-radius: 8px; background: Field; color: FieldText; }
  input[inputmode=numeric] { letter-spacing: 0.3em; font-size: 20px; text-align: center; }
  button { font: inherit; padding: 10px 12px; border-radius: 8px; border: 1px solid #8888; background: ButtonFace; color: ButtonText; cursor: pointer; }
  button[type=submit] { background: #1a73e8; color: white; border-color: #1a73e8; }
  button:disabled { opacity: 0.6; cursor: default; }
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
<form id="phone" hidden novalidate>
  <p>One more step: your phone number. ${escapeHtml(view.organizationName)} uses it to recognize you, and it's verified with a code by SMS.</p>
  <label>Phone number<input id="phone-number" type="tel" autocomplete="tel" placeholder="0912 345 678" required></label>
  <label class="consent"><input id="consent" type="checkbox" required><span>I agree to share my phone number with ${escapeHtml(view.organizationName)}.</span></label>
  <button type="submit">Send code</button>
</form>
<form id="share" hidden novalidate>
  <p>One more step: your phone number <strong id="share-ending"></strong> is verified with OctaP. You choose whether ${escapeHtml(view.organizationName)} gets it.</p>
  <label class="consent"><input id="share-consent" type="checkbox"><span>I agree to share my phone number with ${escapeHtml(view.organizationName)}.</span></label>
  <button type="submit">Continue</button>
</form>
<form id="code" hidden novalidate>
  <p id="code-sent"></p>
  <label>Code<input id="code-value" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456" required></label>
  <button type="submit">Verify</button>
  <button id="resend" type="button" disabled>Send a new code</button>
  <button id="change" type="button">Use another number</button>
</form>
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
  const $ = (id) => document.getElementById(id);
  const post = async (path, body) => {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: config.requestId, ...body }),
    });
    return { response, data: await response.json().catch(() => ({})) };
  };
  // A failure that ends this sign-in goes back to the store; one the customer can fix stays here.
  const fail = (response, data) => {
    const message = data.message || 'Sign-in failed. Close this window and try again.';
    reply({ error: { status: response.status, message } });
    throw new Error(message);
  };
  const finish = (data) => {
    reply({ result: data });
    window.close();
  };
  const busy = (form, value) => form.querySelectorAll('button, input').forEach((el) => { el.disabled = value; });
  let resendTimer;
  const countdown = (resendAfter) => {
    clearInterval(resendTimer);
    const resend = $('resend');
    resend.dataset.after = resendAfter;
    const tick = () => {
      const left = Math.ceil((Date.parse(resendAfter) - Date.now()) / 1000);
      resend.disabled = left > 0;
      resend.textContent = left > 0 ? 'Send a new code in ' + left + 's' : 'Send a new code';
      if (left <= 0) clearInterval(resendTimer);
    };
    tick();
    resendTimer = setInterval(tick, 1000);
  };
  const sendCode = async () => {
    error.textContent = '';
    const form = $('phone');
    busy(form, true);
    try {
      const { response, data } = await post('/v1/identity/sign-in/phone', {
        phoneNumber: $('phone-number').value,
        consent: $('consent').checked,
      });
      if (response.status === 404) fail(response, data);
      if (!response.ok) { error.textContent = data.message || 'The code could not be sent. Try again.'; return; }
      form.hidden = true;
      $('code').hidden = false;
      $('code-sent').textContent = 'Enter the 6-digit code sent to ' + data.phoneNumber + '.';
      $('code-value').value = '';
      $('code-value').focus();
      countdown(data.resendAfter);
    } finally {
      busy(form, false);
    }
  };
  $('phone').addEventListener('submit', (event) => {
    event.preventDefault();
    sendCode().catch((cause) => { error.textContent = cause.message; });
  });
  $('resend').addEventListener('click', () => {
    $('code').hidden = true;
    $('phone').hidden = false;
    sendCode().catch((cause) => { error.textContent = cause.message; });
  });
  $('change').addEventListener('click', () => {
    error.textContent = '';
    $('code').hidden = true;
    $('phone').hidden = false;
    $('phone-number').focus();
  });
  $('code').addEventListener('submit', (event) => {
    event.preventDefault();
    error.textContent = '';
    const form = $('code');
    busy(form, true);
    post('/v1/identity/sign-in/phone/verify', { code: $('code-value').value.trim() })
      .then(({ response, data }) => {
        if (response.ok) return finish(data);
        if (response.status === 404 || response.status === 403) fail(response, data);
        error.textContent = data.message || 'The code could not be checked. Try again.';
      })
      .catch((cause) => { error.textContent = cause.message; })
      .finally(() => { busy(form, false); if ($('resend').dataset.after) countdown($('resend').dataset.after); });
  });
  $('share').addEventListener('submit', (event) => {
    event.preventDefault();
    error.textContent = '';
    const form = $('share');
    busy(form, true);
    post('/v1/identity/sign-in/phone/share', { share: $('share-consent').checked })
      .then(({ response, data }) => (response.ok ? finish(data) : fail(response, data)))
      .catch((cause) => { error.textContent = cause.message; })
      .finally(() => { busy(form, false); });
  });
  const complete = async (credential) => {
    error.textContent = '';
    const { response, data } = await post('/v1/identity/sign-in/complete', { credential });
    if (!response.ok) fail(response, data);
    if (data.phoneRequired) {
      $('google').hidden = true;
      $('phone').hidden = false;
      $('phone-number').focus();
      return;
    }
    if (data.phoneShareRequired) {
      $('google').hidden = true;
      $('share-ending').textContent = 'ending in ' + data.phoneNumberEnding;
      $('share').hidden = false;
      return;
    }
    finish(data);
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
