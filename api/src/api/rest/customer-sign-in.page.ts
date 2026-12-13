import type { MarketingChannel, SignInProfileField } from '@octap/contracts';
import type { SignInPageView } from '#domain/identity/identity.service.js';
import { SIGN_IN_PROFILE_FIELDS, marketingChannelsOf } from '#domain/identity/sign-in-profile.js';

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** JSON inside a `<script>` must not be able to close the tag. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

/** The new-member step's optional inputs, one per detail a business may ask for, in this order. */
const OPTIONAL = '<span class="optional">(optional)</span>';
type DetailField = Exclude<SignInProfileField, `MARKETING_${string}`>;
const PROFILE_INPUTS: Record<DetailField, string> = {
  DATE_OF_BIRTH: `<label class="field"><span>Date of birth ${OPTIONAL}</span><input id="date-of-birth" type="date" autocomplete="bday" min="1900-01-01"></label>`,
  GENDER: `<label class="field"><span>Gender ${OPTIONAL}</span><select id="gender"><option value="">Prefer not to say</option><option value="MALE">Male</option><option value="FEMALE">Female</option><option value="OTHER">Other</option></select></label>`,
  ADDRESS: `<label class="field"><span>Address ${OPTIONAL}</span><input id="address" type="text" autocomplete="street-address" maxlength="200"></label>`,
  OCCUPATION: `<label class="field"><span>Occupation ${OPTIONAL}</span><input id="occupation" type="text" autocomplete="organization-title" maxlength="100"></label>`,
  MONTHLY_INCOME: `<label class="field"><span>Monthly income ${OPTIONAL}</span><select id="monthly-income"><option value="">Prefer not to say</option><option value="UNDER_5M">Under 5 million ₫</option><option value="FROM_5M_TO_10M">5–10 million ₫</option><option value="FROM_10M_TO_20M">10–20 million ₫</option><option value="FROM_20M_TO_50M">20–50 million ₫</option><option value="OVER_50M">Over 50 million ₫</option></select></label>`,
  MARITAL_STATUS: `<label class="field"><span>Marital status ${OPTIONAL}</span><select id="marital-status"><option value="">Prefer not to say</option><option value="SINGLE">Single</option><option value="MARRIED">Married</option><option value="DIVORCED">Divorced</option><option value="WIDOWED">Widowed</option></select></label>`,
};
const profileInputs = (fields: readonly SignInProfileField[]) =>
  SIGN_IN_PROFILE_FIELDS.filter((field): field is DetailField => fields.includes(field) && field in PROFILE_INPUTS)
    .map((field) => `\n  ${PROFILE_INPUTS[field as DetailField]}`)
    .join('');

/**
 * A box for each channel the business asks about, after the required agreement and apart from it:
 * never ticked for the customer, and never needed to continue.
 */
const MARKETING_LABELS: Record<MarketingChannel, string> = { EMAIL: 'email', SMS: 'SMS', ZALO: 'Zalo' };
const marketingInputs = (fields: readonly SignInProfileField[], name: string) => {
  const channels = marketingChannelsOf(fields);
  if (!channels.length) return '';
  const boxes = channels
    .map(
      (channel) =>
        `\n    <label class="consent"><input id="marketing-${channel.toLowerCase()}" type="checkbox"><span>Send me offers by ${MARKETING_LABELS[channel]}</span></label>`,
    )
    .join('');
  return `\n  <fieldset class="marketing"><legend>Offers from ${name} ${OPTIONAL}</legend>${boxes}\n  </fieldset>`;
};

/** The message type `@octap/browser-sdk` listens for. */
export const SIGN_IN_MESSAGE = 'octap:sign-in';

/** Manrope for text, JetBrains Mono for hosts. `display=swap` shows the fallback until they load. */
const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500&family=Manrope:wght@400;500;600;700;800&display=swap">`;

/**
 * OctaP's colors, from octap-web's shared `octap-light` theme. Always light, on white: the page opens
 * over a store's own site, so it doesn't follow the device into dark mode.
 */
const STYLE = `
  :root {
    color-scheme: light;
    --primary: #9f0261; --primary-soft: #fbe7f1;
    --ground: #ffffff; --surface: #ffffff; --line: #e9e6e1; --chip: #f1efeb;
    --ink: #1a1523; --muted: #5f5b66; --ok: #15803d; --error: #dc2626; --error-soft: #fef2f2;
    --sans: 'Manrope', system-ui, -apple-system, 'Segoe UI', sans-serif;
    --mono: 'JetBrains Mono', ui-monospace, 'Cascadia Code', Consolas, monospace;
    font-family: var(--sans);
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; background: var(--ground); color: var(--ink); }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 20px; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 600; font-size: 14px; }
  .mark { flex: none; width: 28px; height: 28px; border-radius: 8px; background: var(--primary); display: grid; place-items: center; }
  .mark svg { width: 19px; height: 19px; }
  .origin {
    display: flex; align-items: center; gap: 6px; padding: 4px 10px; border: 1px solid var(--line); border-radius: 999px;
    background: var(--surface); font: 500 12px var(--mono); color: var(--muted);
  }
  .origin:has(#host:empty) { display: none; }
  .origin svg { width: 12px; height: 12px; }
  main { flex: 1; display: grid; place-items: center; padding: 0 16px 32px; }
  .card { width: min(448px, 100%); background: var(--surface); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
  .card-body { padding: 32px 28px 28px; text-align: center; }
  .pair { display: flex; align-items: center; justify-content: center; gap: 16px; margin-bottom: 28px; }
  .pair > img, .pair > span:not(.link) { flex: none; width: 64px; height: 64px; border-radius: 14px; }
  .org-logo { object-fit: cover; border: 1px solid var(--line); }
  .org-tile { display: grid; place-items: center; background: var(--primary-soft); color: var(--primary); }
  .org-tile svg { width: 28px; height: 28px; }
  .octap-tile { display: grid; place-items: center; background: var(--primary); }
  .octap-tile svg { width: 42px; height: 42px; }
  .link { display: grid; place-items: center; color: var(--muted); }
  .link svg { width: 22px; height: 22px; }
  h1 { font: 800 26px/1.2 var(--sans); letter-spacing: -0.02em; margin: 0 0 12px; overflow-wrap: anywhere; }
  p { margin: 0; }
  .lead { color: var(--muted); font-size: 14px; line-height: 1.65; }
  .lead strong, .step strong { font: 500 12px var(--mono); color: var(--ink); background: var(--chip); padding: 2px 6px; border-radius: 4px; }
  #google { display: flex; justify-content: center; min-height: 40px; margin-top: 24px; }
  #status { display: flex; align-items: center; justify-content: center; gap: 10px; min-height: 40px; margin-top: 24px; color: var(--muted); font-size: 14px; }
  [hidden] { display: none !important; }
  .spinner { width: 16px; height: 16px; border-radius: 50%; border: 2px solid var(--primary-soft); border-top-color: var(--primary); animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 2.4s; } }
  .step { display: grid; gap: 16px; margin-top: 8px; text-align: left; }
  .step > p { color: var(--muted); font-size: 14px; line-height: 1.65; text-align: center; }
  .field { display: grid; gap: 6px; font-size: 13px; font-weight: 600; }
  .field input, .field select {
    font: 500 15px var(--sans); color: var(--ink); background: var(--surface); padding: 11px 12px;
    border: 1px solid var(--line); border-radius: 8px; outline: none;
  }
  .field .optional { font-weight: 400; color: var(--muted); }
  .field input:focus, .field select:focus { border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
  .field input[inputmode=numeric] { font: 500 22px var(--mono); letter-spacing: 0.4em; text-align: center; padding-left: calc(12px + 0.4em); }
  .consent { display: flex; gap: 10px; align-items: flex-start; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .marketing { border: 0; margin: 0; padding: 0; display: grid; gap: 8px; }
  .marketing legend { padding: 0; margin-bottom: 8px; font-size: 13px; font-weight: 600; }
  .consent input { flex: none; width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--primary); }
  .step button { font: 600 14px var(--sans); border-radius: 8px; cursor: pointer; }
  .step button[type=submit] { height: 44px; border: 0; background: var(--primary); color: #fff; }
  .step button:disabled { opacity: 0.55; cursor: default; }
  /* The phone steps hold more, so the header shrinks to keep the popup (480x640) free of scrolling. */
  .compact .card-body { padding-top: 24px; }
  .compact .pair { margin-bottom: 20px; }
  .compact .pair > img, .compact .pair > span:not(.link) { width: 48px; height: 48px; border-radius: 12px; }
  .compact .octap-tile svg { width: 32px; height: 32px; }
  .compact .org-tile svg { width: 22px; height: 22px; }
  .compact h1 { font-size: 22px; }
  .compact .step { gap: 14px; }
  .compact #error { margin-top: 12px; }
  /* The notes are about Google sign-in, which is done by then. */
  .compact .notes { display: none; }
  .actions { display: flex; justify-content: center; gap: 4px; }
  .actions button { padding: 6px 10px; border: 0; background: none; color: var(--muted); font-weight: 500; font-size: 13px; }
  .actions button:not(:disabled):hover { color: var(--primary); }
  #error { margin-top: 16px; padding: 10px 12px; border-radius: 8px; font-size: 13px; line-height: 1.5; color: var(--error); background: var(--error-soft); }
  #error:empty { display: none; }
  .notes { list-style: none; margin: 0; padding: 20px 28px 22px; border-top: 1px solid var(--line); display: grid; gap: 12px; }
  .notes li { display: flex; gap: 10px; align-items: flex-start; color: var(--muted); font-size: 12.5px; line-height: 1.5; }
  .notes svg { flex: none; width: 15px; height: 15px; margin-top: 2px; }
  .notes .ok { color: var(--ok); }
  .error-tile { width: 64px; height: 64px; border-radius: 14px; display: grid; place-items: center; background: var(--error-soft); color: var(--error); margin: 0 auto 28px; }
  .error-tile svg { width: 28px; height: 28px; }
`;

const icon = (paths: string, className = '') =>
  `<svg${className ? ` class="${className}"` : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

/** OctaP's octopus, in white on the brand tile. */
const MARK = `<svg viewBox="0 0 512 512" fill="none" stroke="#fff" stroke-width="40" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<path d="M150 300C128 200 140 56 256 56s128 144 106 244"/>
<path d="M150 300c-8 52-58 66-82 40-18-20-4-48 20-40"/>
<path d="M362 300c8 52 58 66 82 40 18-20 4-48-20-40"/>
<path d="M212 318c-6 84 40 150 170 162"/><path d="M300 318c0 64 40 86 120 76"/>
<circle cx="212" cy="212" r="10" fill="#fff"/><circle cx="300" cy="212" r="10" fill="#fff"/></svg>`;

const LOCK = icon('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>');
const TAG = icon(
  '<path d="M12.6 2.6A2 2 0 0 0 11.2 2H4a2 2 0 0 0-2 2v7.2a2 2 0 0 0 .6 1.4l8.7 8.7a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
);
const SHIELD = icon(
  '<path d="M20 13c0 5-3.5 7.5-7.7 9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  'ok',
);
const EYE_OFF = icon(
  '<path d="M10.7 5.1A10.7 10.7 0 0 1 22 12a10.8 10.8 0 0 1-1.4 2.2M14.1 14.2a3 3 0 0 1-4.2-4.2M17.5 17.5A10.8 10.8 0 0 1 2 12a10.8 10.8 0 0 1 4.4-5.4M2 2l20 20"/>',
);
const ALERT = icon('<circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/>');
const LINK = icon('<path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><path d="M8 12h8"/>');

/** The top bar shows the page's own host, as the address bar would, so a customer can check where they are. */
const shell = (body: string, script = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in with OctaP</title>
${FONTS}<style>${STYLE}</style>${script ? '<script src="https://accounts.google.com/gsi/client" async></script>' : ''}</head>
<body><header><div class="brand"><span class="mark">${MARK}</span>OctaP Core API | Auth</div>
<div class="origin">${LOCK}<span id="host"></span></div></header>
<main><div class="card">${body}</div></main>
<script>document.getElementById('host').textContent = location.host;</script>${script}</body></html>`;

/** A request that cannot start, such as a page the organization did not allow. Nothing is posted back. */
export function renderSignInError(message: string) {
  return shell(`<div class="card-body"><div class="error-tile">${ALERT}</div><h1>Cannot sign in</h1>
<p class="lead" role="alert">${escapeHtml(message)}</p></div>
<ul class="notes"><li>${ALERT}<span>Close this window and try again from the store.</span></li></ul>`);
}

/**
 * Google sign-in for one organization (OCT-394), opened by `@octap/browser-sdk` in a popup. The
 * credential goes to Core only; the result is posted to the opener, and only if the opener's origin
 * is the one the organization allowed (`postMessage`'s target origin), then the window closes.
 * A customer new to this organization gives it a name and a phone number, and verifies the number, first (OCT-280).
 */
export function renderSignInPage(view: SignInPageView) {
  const name = escapeHtml(view.organizationName);
  const logo = view.organizationLogoUrl
    ? `<img src="${escapeHtml(view.organizationLogoUrl)}" class="org-logo" alt="" referrerpolicy="no-referrer">`
    : `<span class="org-tile">${TAG}</span>`;
  return shell(
    `<div class="card-body"><div class="pair">${logo}<span class="link">${LINK}</span><span class="octap-tile">${MARK}</span></div>
<h1>Sign in to ${name}</h1>
<p id="intro" class="lead">Sign in to collect and use your points at <strong>${escapeHtml(new URL(view.origin).host)}</strong>.
Signing in the first time joins its loyalty program.</p>
<div id="google"></div>
<div id="status" role="status" hidden><span class="spinner" aria-hidden="true"></span>Finishing sign-in...</div>
<form id="phone" class="step" hidden novalidate>
  <p>One more step: your name and phone number${profileInputs(view.profileFields) ? ', and a few details if you like' : ''}. We'll verify the number with a code by SMS.</p>
  <label class="field">Your name<input id="display-name" type="text" autocomplete="name" maxlength="80" required></label>
  <label class="field">Phone number<input id="phone-number" type="tel" autocomplete="tel" placeholder="0912 345 678" required></label>${profileInputs(view.profileFields)}
  <label class="consent"><input id="consent" type="checkbox" required><span>I agree to share the above information with ${name}.</span></label>${marketingInputs(view.profileFields, name)}
  <button type="submit">Send code</button>
</form>
<form id="code" class="step" hidden novalidate>
  <p id="code-sent"></p>
  <label class="field">Code<input id="code-value" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456" required></label>
  <button type="submit">Verify</button>
  <div class="actions"><button id="resend" type="button" disabled>Send a new code</button><button id="change" type="button">Use another number</button></div>
</form>
<p id="error" role="alert"></p></div>
<ul class="notes">
<li>${SHIELD}<span>One Google account, no store password. Your OctaP membership syncs automatically.</span></li>
<li>${EYE_OFF}<span>Secured by OctaP. The store never sees your Google sign-in.</span></li>
</ul>`,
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
  const $ = (id) => document.getElementById(id);
  const error = $('error');
  // A date of birth can't be in the future.
  if ($('date-of-birth')) $('date-of-birth').max = new Date().toISOString().slice(0, 10);
  // One step shows at a time: the Google button, the wait after it, or a phone form.
  const step = (shown) => {
    for (const id of ['google', 'status', 'phone', 'code']) $(id).hidden = id !== shown;
    const form = shown === 'phone' || shown === 'code';
    $('intro').hidden = form;
    document.body.classList.toggle('compact', form);
  };
  const reply = (message) => {
    if (window.opener) window.opener.postMessage({ type: config.type, ...message }, config.origin);
  };
  if (!window.opener) {
    step(null);
    $('intro').hidden = false;
    error.textContent = 'Open this page from the store\\'s sign-in button.';
    return;
  }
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
    step('status');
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
      // The optional details this business asks for: an empty one is left out.
      const optional = (id) => ($(id) && $(id).value) || undefined;
      const { response, data } = await post('/v1/identity/sign-in/phone', {
        displayName: $('display-name').value,
        phoneNumber: $('phone-number').value,
        dateOfBirth: optional('date-of-birth'),
        gender: optional('gender'),
        address: optional('address'),
        occupation: optional('occupation'),
        monthlyIncome: optional('monthly-income'),
        maritalStatus: optional('marital-status'),
        consent: $('consent').checked,
        // A box the page doesn't show is left out; one it shows says yes or no.
        marketingEmail: $('marketing-email') ? $('marketing-email').checked : undefined,
        marketingSms: $('marketing-sms') ? $('marketing-sms').checked : undefined,
        marketingZalo: $('marketing-zalo') ? $('marketing-zalo').checked : undefined,
      });
      if (response.status === 404) fail(response, data);
      if (!response.ok) { error.textContent = data.message || 'The code could not be sent. Try again.'; return; }
      step('code');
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
    step('phone');
    sendCode().catch((cause) => { error.textContent = cause.message; });
  });
  $('change').addEventListener('click', () => {
    error.textContent = '';
    step('phone');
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
  const complete = async (credential) => {
    error.textContent = '';
    step('status');
    const { response, data } = await post('/v1/identity/sign-in/complete', { credential });
    if (!response.ok) fail(response, data);
    if (data.phoneRequired) {
      // Google's name, which the customer keeps or changes.
      $('display-name').value = data.displayName || '';
      step('phone');
      ($('display-name').value ? $('phone-number') : $('display-name')).focus();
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
      callback: ({ credential }) => { complete(credential).catch((cause) => { step('google'); error.textContent = cause.message; }); },
    });
    // Google caps its button at 400px; fill the card up to that.
    const button = $('google');
    const width = Math.min(400, Math.max(200, button.clientWidth));
    google.accounts.id.renderButton(button, { theme: 'outline', size: 'large', shape: 'rectangular', text: 'signin_with', width });
  };
  start();
})();
</script>`,
  );
}

/** The message type the member portal listens for. */
export const MEMBER_PORTAL_SIGN_IN_MESSAGE = 'octap:member-portal-sign-in';

export interface MemberPortalSignInPageView {
  requestId: string;
  googleClientId: string;
  nonce: string;
  origin: string;
}

/**
 * Google sign-in to the member portal, opened by the portal in a popup. The same Google client as a
 * store's sign-in, so the customer is the same person, with the same points, everywhere. The session
 * is posted only to the portal's own origin, then the window closes. Google signs a returning
 * customer in by itself (`auto_select`) while their Google session lives.
 */
export function renderMemberPortalSignInPage(view: MemberPortalSignInPageView) {
  return shell(
    `<div class="card-body"><div class="pair"><span class="octap-tile">${MARK}</span></div>
<h1>See your points and vouchers</h1>
<p id="intro" class="lead">Sign in with the Google account you use at the shops. Signing in here joins nothing and shares nothing with any shop.</p>
<div id="google"></div>
<div id="status" role="status" hidden><span class="spinner" aria-hidden="true"></span>Finishing sign-in...</div>
<p id="error" role="alert"></p></div>
<ul class="notes">
<li>${SHIELD}<span>Only you see this. Shops are not told when you look.</span></li>
<li>${EYE_OFF}<span>Secured by OctaP. No shop sees your Google sign-in.</span></li>
</ul>`,
    `<script id="config" type="application/json">${scriptJson({
      requestId: view.requestId,
      googleClientId: view.googleClientId,
      nonce: view.nonce,
      origin: view.origin,
      type: MEMBER_PORTAL_SIGN_IN_MESSAGE,
    })}</script>
<script>
(() => {
  const config = JSON.parse(document.getElementById('config').textContent);
  const $ = (id) => document.getElementById(id);
  const reply = (message) => {
    if (window.opener) window.opener.postMessage({ type: config.type, ...message }, config.origin);
  };
  if (!window.opener) {
    $('error').textContent = 'Open this page from the sign-in button of your OctaP account page.';
    return;
  }
  const complete = async (credential) => {
    $('google').hidden = true;
    $('status').hidden = false;
    const response = await fetch('/v1/identity/portal/sign-in/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: config.requestId, credential }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      reply({ error: { status: response.status, message: data.message || 'Sign-in failed. Try again.' } });
      throw new Error(data.message || 'Sign-in failed. Close this window and try again.');
    }
    reply({ result: data });
    window.close();
  };
  const start = () => {
    if (!window.google?.accounts?.id) { setTimeout(start, 100); return; }
    google.accounts.id.initialize({
      client_id: config.googleClientId,
      nonce: config.nonce,
      auto_select: true,
      callback: ({ credential }) => {
        complete(credential).catch((cause) => { $('status').hidden = true; $('google').hidden = false; $('error').textContent = cause.message; });
      },
    });
    const button = $('google');
    const width = Math.min(400, Math.max(200, button.clientWidth));
    google.accounts.id.renderButton(button, { theme: 'outline', size: 'large', shape: 'rectangular', text: 'signin_with', width });
    google.accounts.id.prompt();
  };
  start();
})();
</script>`,
  );
}
