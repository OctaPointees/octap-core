import type { PendingAuthorizationView } from '#domain/mcp-auth/mcp-oauth.service.js';

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** JSON inside a `<script>` must not be able to close the tag. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

/** Manrope for text, JetBrains Mono for hosts, as on the customer sign-in page. */
const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500&family=Manrope:wght@400;500;600;700;800&display=swap">`;

/**
 * OctaP's light theme, the customer sign-in page's look. Always light, on white: it opens from an MCP
 * client's own window, so it doesn't follow the device into dark mode.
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
  .pair > span:not(.link) { flex: none; width: 64px; height: 64px; border-radius: 14px; }
  .app-tile { display: grid; place-items: center; background: var(--primary-soft); color: var(--primary); }
  .app-tile svg { width: 28px; height: 28px; }
  .octap-tile { display: grid; place-items: center; background: var(--primary); }
  .octap-tile svg { width: 42px; height: 42px; }
  .link { display: grid; place-items: center; color: var(--muted); }
  .link svg { width: 22px; height: 22px; }
  h1 { font: 800 26px/1.2 var(--sans); letter-spacing: -0.02em; margin: 0 0 12px; overflow-wrap: anywhere; }
  p { margin: 0; }
  .lead { color: var(--muted); font-size: 14px; line-height: 1.65; }
  .lead strong { color: var(--ink); }
  .host { font: 500 12px var(--mono); color: var(--ink); background: var(--chip); padding: 2px 6px; border-radius: 4px; }
  .choice {
    display: flex; gap: 10px; align-items: flex-start; margin-top: 24px; padding: 14px; text-align: left;
    border: 1px solid var(--line); border-radius: 8px; font-size: 13px; line-height: 1.55; color: var(--muted); cursor: pointer;
  }
  .choice:has(input:checked) { border-color: var(--primary); background: var(--primary-soft); }
  .choice strong { color: var(--ink); }
  .choice input { flex: none; width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--primary); }
  .read-only { margin-top: 20px; font-size: 13px; color: var(--muted); }
  #step { margin-top: 24px; display: grid; gap: 10px; text-align: left; }
  #google { display: flex; justify-content: center; min-height: 40px; }
  #step > p { color: var(--muted); font-size: 14px; line-height: 1.6; text-align: center; }
  #step button {
    display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; padding: 12px 14px;
    border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink);
    font: 600 14px var(--sans); text-align: left; cursor: pointer;
  }
  #step button:hover, #step button:focus-visible { border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); outline: none; }
  #error { margin-top: 16px; padding: 10px 12px; border-radius: 8px; font-size: 13px; line-height: 1.5; color: var(--error); background: var(--error-soft); }
  #error:empty { display: none; }
  [hidden] { display: none !important; }
  .notes { list-style: none; margin: 0; padding: 20px 28px 22px; border-top: 1px solid var(--line); display: grid; gap: 12px; text-align: left; }
  .notes li { display: flex; gap: 10px; align-items: flex-start; color: var(--muted); font-size: 12.5px; line-height: 1.5; }
  .notes svg { flex: none; width: 15px; height: 15px; margin-top: 2px; }
  .notes .ok { color: var(--ok); }
  .error-tile { width: 64px; height: 64px; border-radius: 14px; display: grid; place-items: center; background: var(--error-soft); color: var(--error); margin: 0 auto 28px; }
  .error-tile svg { width: 28px; height: 28px; }
`;

const icon = (paths: string, className = '') =>
  `<svg${className ? ` class="${className}"` : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

/** OctaP's octopus, in white on the brand tile (the customer sign-in page's). */
const MARK = `<svg viewBox="0 0 512 512" fill="none" stroke="#fff" stroke-width="40" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<path d="M150 300C128 200 140 56 256 56s128 144 106 244"/>
<path d="M150 300c-8 52-58 66-82 40-18-20-4-48 20-40"/>
<path d="M362 300c8 52 58 66 82 40 18-20 4-48-20-40"/>
<path d="M212 318c-6 84 40 150 170 162"/><path d="M300 318c0 64 40 86 120 76"/>
<circle cx="212" cy="212" r="10" fill="#fff"/><circle cx="300" cy="212" r="10" fill="#fff"/></svg>`;

const LOCK = icon('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>');
const LINK = icon('<path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><path d="M8 12h8"/>');
const PLUG = icon(
  '<path d="M12 22v-5"/><path d="M9 8V2M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z"/>',
);
const SHIELD = icon(
  '<path d="M20 13c0 5-3.5 7.5-7.7 9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  'ok',
);
const CLOCK = icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>');
const ALERT = icon('<circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/>');

/** The top bar shows the page's own host, as the address bar would, so the user can check where they are. */
const shell = (body: string, script = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>OctaP sign-in</title>
${FONTS}<style>${STYLE}</style>${script ? '<script src="https://accounts.google.com/gsi/client" async></script>' : ''}</head>
<body><header><div class="brand"><span class="mark">${MARK}</span>OctaP Core API | Connect an app</div>
<div class="origin">${LOCK}<span id="host"></span></div></header>
<main><div class="card">${body}</div></main>
<script>document.getElementById('host').textContent = location.host;</script>${script}</body></html>`;

/** Page shown when the authorization request itself is invalid: never redirect to an unverified URI. */
export function renderAuthorizationError(message: string) {
  return shell(`<div class="card-body"><div class="error-tile">${ALERT}</div><h1>Cannot sign in</h1>
<p class="lead" role="alert">${escapeHtml(message)}</p></div>
<ul class="notes"><li>${ALERT}<span>Start the connection again from your MCP client.</span></li></ul>`);
}

/**
 * The consent page: Google sign-in (Google Identity Services, with the request id as nonce), then an
 * organization picker when the user belongs to several. Each step posts JSON back to Core.
 */
export function renderAuthorizationPage(view: PendingAuthorizationView) {
  // A host that asked to make changes: the choice comes with the organization step, after Google.
  const write = view.canWrite
    ? `<p class="read-only">After you sign in, you choose the organization and whether it may also make changes.</p>`
    : '<p class="read-only">It cannot change anything.</p>';
  const choice = view.canWrite
    ? `<label class="choice" id="write-choice" hidden><input type="checkbox" id="allow-write"><span><strong>Also allow it to make
changes</strong>: create and edit vouchers, submit them, and approve, reject or pause them if you are the
Owner. Every change is shown to you first and is made only after you confirm it.</span></label>`
    : '';
  return shell(
    `<div class="card-body"><div class="pair"><span class="app-tile">${PLUG}</span><span class="link">${LINK}</span><span class="octap-tile">${MARK}</span></div>
<h1>Connect ${escapeHtml(view.clientName)} to OctaP</h1>
<p class="lead">It will be able to <strong>read</strong> data of one organization you belong to, as you, for one hour.</p>
${write}
${choice}
<div id="step"><div id="google"></div></div>
<p id="error" role="alert"></p></div>
<ul class="notes">
<li>${SHIELD}<span>After sign-in you return to <span class="host">${escapeHtml(view.redirectHost)}</span>. Only continue if you started this from your own MCP client.</span></li>
<li>${CLOCK}<span>The connection lasts one hour at a time. You can end it any time from the console's MCP page.</span></li>
</ul>`,
    `<script id="config" type="application/json">${scriptJson({ requestId: view.requestId, googleClientId: view.googleClientId })}</script>
<script>
(() => {
  const config = JSON.parse(document.getElementById('config').textContent);
  const step = document.getElementById('step');
  const error = document.getElementById('error');
  const post = async (path, body) => {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || 'Sign-in failed. Start again from your MCP client.');
    return data;
  };
  const next = (result) => {
    if (result.redirectTo) { step.textContent = 'Signed in. Returning to your MCP client…'; window.location.assign(result.redirectTo); return; }
    // A host that asked to make changes: the user decides here, with the organization.
    document.getElementById('write-choice')?.removeAttribute('hidden');
    step.replaceChildren(Object.assign(document.createElement('p'), { textContent: 'Choose the organization to connect:' }));
    for (const organization of result.organizations) {
      const button = document.createElement('button');
      button.textContent = organization.name + (organization.persona === 'BUSINESS_OWNER' ? ' (Owner)' : ' (Developer)');
      button.addEventListener('click', () => {
        error.textContent = '';
        const allowWrite = document.getElementById('allow-write')?.checked === true;
        post('/oauth/authorize/organization', { requestId: config.requestId, organizationId: organization.organizationId, allowWrite })
          .then(next, (cause) => { error.textContent = cause.message; });
      });
      step.append(button);
    }
  };
  const start = () => {
    if (!window.google?.accounts?.id) { setTimeout(start, 100); return; }
    google.accounts.id.initialize({
      client_id: config.googleClientId,
      nonce: config.requestId,
      auto_select: false,
      callback: ({ credential }) => {
        error.textContent = '';
        post('/oauth/authorize/google', { requestId: config.requestId, credential })
          .then(next, (cause) => { error.textContent = cause.message; });
      },
    });
    google.accounts.id.renderButton(document.getElementById('google'), { theme: 'outline', size: 'large', text: 'signin_with' });
  };
  start();
})();
</script>`,
  );
}
