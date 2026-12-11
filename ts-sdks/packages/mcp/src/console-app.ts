import type { McpServer } from '@modelcontextprotocol/server';

/**
 * The OctaP card: an MCP App (the `io.modelcontextprotocol/ui` extension, spec 2026-01-26) that hosts
 * such as Claude and Claude Desktop draw inside the chat for a tool's answer. It shows a button for
 * each console link the answer carries (`consoleLinks`), which opens that console page, and, for a
 * prepared change, its summary with Confirm and Cancel: Confirm calls `confirm_change`, as the user's
 * own click. Hosts without MCP Apps ignore the tool's `_meta.ui` and show the answer as text, as before.
 *
 * Plain HTML and JavaScript with no external resource, so the host's default CSP (nothing outside)
 * holds. Everything it shows is set with `textContent`, never parsed as HTML.
 */
export const CARD_URI = 'ui://octap/card';
export const CARD_MIME_TYPE = 'text/html;profile=mcp-app';

/** The tool `_meta` that links a tool to the card: the current key and the legacy one hosts still read. */
export const CARD_TOOL_META = { ui: { resourceUri: CARD_URI }, 'ui/resourceUri': CARD_URI } as const;

export const CARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OctaP</title>
<style>
  :root { color-scheme: light dark; --fg:#1f2328; --muted:#59636e; --line:#d1d9e0; --bg:transparent; --accent:#ab2873; --accent-fg:#fff; --ok:#1a7f37; --err:#cf222e; }
  :root.dark { --fg:#e6edf3; --muted:#9198a1; --line:#3d444d; --accent:#e05aa4; --accent-fg:#1b1b1b; --ok:#3fb950; --err:#f85149; }
  * { box-sizing: border-box; }
  body { margin:0; padding:12px; font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; color:var(--fg); background:var(--bg); }
  .head { display:flex; align-items:center; gap:8px; font-weight:600; margin-bottom:8px; }
  .dot { width:10px; height:10px; border-radius:50%; background:var(--accent); flex:none; }
  .summary { border:1px solid var(--line); border-radius:8px; padding:10px; margin-bottom:10px; white-space:pre-wrap; }
  .note { color:var(--muted); font-size:13px; margin:6px 0 10px; }
  .row { display:flex; flex-wrap:wrap; gap:8px; }
  button { font:inherit; border-radius:6px; padding:6px 12px; cursor:pointer; border:1px solid var(--line); background:transparent; color:var(--fg); }
  button.primary { background:var(--accent); color:var(--accent-fg); border-color:var(--accent); font-weight:600; }
  button:disabled { opacity:.55; cursor:default; }
  .ok { color:var(--ok); font-weight:600; margin-bottom:6px; }
  .err { color:var(--err); margin:6px 0; }
  .url { font-size:12px; color:var(--muted); word-break:break-all; }
  .rows { display:grid; grid-template-columns:auto 1fr; gap:6px 16px; border:1px solid var(--line); border-radius:8px; padding:10px 12px; margin-bottom:10px; }
  .rows dt { color:var(--muted); }
  .rows dd { margin:0; font-weight:500; overflow-wrap:anywhere; }
  .people { display:flex; flex-direction:column; gap:6px; margin-bottom:10px; }
  .person { display:flex; align-items:center; gap:10px; width:100%; text-align:left; padding:8px 10px; border:1px solid var(--line); border-radius:8px; }
  .person:hover { border-color:var(--accent); }
  .avatar { width:30px; height:30px; border-radius:50%; background:var(--accent); color:var(--accent-fg); display:flex; align-items:center; justify-content:center; font-weight:700; flex:none; }
  .who { display:flex; flex-direction:column; min-width:0; flex:1; }
  .who b { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .who span { color:var(--muted); font-size:12px; }
  .go { color:var(--accent); font-size:12px; flex:none; }
</style>
</head>
<body>
<div id="root"></div>
<script>
(function () {
  var nextId = 1, pending = {}, root = document.getElementById('root');
  function send(msg) { window.parent.postMessage(msg, '*'); }
  function request(method, params) {
    var id = nextId++;
    send({ jsonrpc: '2.0', id: id, method: method, params: params || {} });
    return new Promise(function (resolve, reject) { pending[id] = { resolve: resolve, reject: reject }; });
  }
  function notify(method, params) { send({ jsonrpc: '2.0', method: method, params: params || {} }); }
  function resize() {
    notify('ui/notifications/size-changed', { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight });
  }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function valueOf(result) {
    if (!result) return null;
    if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
    var first = result.content && result.content[0];
    if (first && first.type === 'text') { try { return JSON.parse(first.text); } catch (e) { return null; } }
    return null;
  }
  function linkButtons(links, parent) {
    if (!links || !links.length) return;
    var row = el('div', 'row');
    links.forEach(function (link) {
      var b = el('button', '', 'Open ' + link.label);
      b.onclick = function () {
        request('ui/open-link', { url: link.url }).catch(function () {
          var u = el('div', 'url', link.url); parent.appendChild(u); resize();
        });
      };
      row.appendChild(b);
    });
    parent.appendChild(row);
  }
  function openLink(url, parent) {
    request('ui/open-link', { url: url }).catch(function () { parent.appendChild(el('div', 'url', url)); resize(); });
  }
  // The members an answer is about, each as a card that opens them in the console: a member's contact is
  // never shown to the model, so the console is where the user sees it.
  function memberCards(value, links) {
    var members = Array.isArray(value.members) ? value.members : value.member && typeof value.member === 'object' ? [value.member] : [];
    var used = {};
    var list = el('div', 'people');
    members.forEach(function (m) {
      if (!m || !m.memberId) return;
      var link = (links || []).filter(function (l) { return l.url.indexOf('open=' + m.memberId) !== -1; })[0];
      if (!link) return;
      used[link.url] = true;
      var name = m.displayName || m.name || 'Member';
      var card = el('button', 'person');
      card.appendChild(el('span', 'avatar', name.trim().charAt(0).toUpperCase() || '?'));
      var who = el('span', 'who'); who.appendChild(el('b', '', name));
      var details = [m.level && m.level.name, m.status].filter(Boolean).join(' · ');
      if (details) who.appendChild(el('span', '', details));
      card.appendChild(who); card.appendChild(el('span', 'go', 'Open in console ›'));
      card.onclick = function () { openLink(link.url, root); };
      list.appendChild(card);
    });
    if (list.childNodes.length) root.appendChild(list);
    return (links || []).filter(function (l) { return !used[l.url]; });
  }
  function rows(list) {
    var dl = el('dl', 'rows');
    list.forEach(function (row) { dl.appendChild(el('dt', '', row.label)); dl.appendChild(el('dd', '', row.value)); });
    root.appendChild(dl);
  }
  function render(value) {
    root.textContent = '';
    if (!value) return;
    var head = el('div', 'head'); head.appendChild(el('span', 'dot'));
    if (value.confirmationId && value.summary) {
      head.appendChild(el('span', '', value.title || 'Change to confirm'));
      root.appendChild(head);
      if (value.details && value.details.length) rows(value.details);
      else root.appendChild(el('div', 'summary', value.summary));
      root.appendChild(el('div', 'note', 'Nothing has changed yet. Confirm makes this change in OctaP.'));
      var row = el('div', 'row'), ok = el('button', 'primary', 'Confirm'), no = el('button', '', 'Cancel');
      ok.onclick = function () {
        ok.disabled = no.disabled = true; ok.textContent = 'Confirming…';
        request('tools/call', { name: 'confirm_change', arguments: { confirmationId: value.confirmationId } })
          .then(function (result) {
            if (result && result.isError) throw new Error(((result.content || [])[0] || {}).text || 'OctaP refused this change.');
            var applied = valueOf(result);
            render(applied);
            request('ui/update-model-context', { content: [{ type: 'text', text: 'The user confirmed this OctaP change in the card: ' + (applied && applied.summary || value.summary) }] }).catch(function () {});
          })
          .catch(function (error) {
            ok.textContent = 'Confirm'; ok.disabled = no.disabled = false;
            root.appendChild(el('div', 'err', String(error && error.message || error))); resize();
          });
      };
      no.onclick = function () {
        ok.disabled = no.disabled = true;
        root.appendChild(el('div', 'note', 'Not confirmed: nothing changed.'));
        request('ui/update-model-context', { content: [{ type: 'text', text: 'The user cancelled this OctaP change in the card; nothing changed.' }] }).catch(function () {});
        resize();
      };
      row.appendChild(ok); row.appendChild(no); root.appendChild(row);
    } else if (value.done === true) {
      head.appendChild(el('span', '', 'Done'));
      root.appendChild(head);
      var made = [];
      if (value.voucher) {
        made.push({ label: 'Voucher', value: value.voucher.title + (value.voucher.code ? ' (' + value.voucher.code + ')' : '') });
        made.push({ label: 'Status', value: value.voucher.status === 'DRAFT' && value.voucher.publishStatus === 'PUBLISHING' ? 'Publishing' : String(value.voucher.status || '').replace(/_/g, ' ') });
      } else if (value.campaign) {
        made.push({ label: 'Campaign', value: value.campaign.name });
        made.push({ label: 'Status', value: String(value.campaign.status || '') });
      } else if (value.batch) {
        made.push({ label: 'Batch', value: value.batch.name || 'Voucher import' });
      }
      root.appendChild(el('div', 'ok', '✓ The change is made.'));
      if (made.length) rows(made);
      else root.appendChild(el('div', 'note', value.summary || ''));
      // nextStep is for the model; the user is told only what is still on its way.
      if (value.voucher && value.voucher.publishStatus === 'PUBLISHING')
        root.appendChild(el('div', 'note', 'Publishing on-chain: it goes live in a few seconds.'));
      else if (value.outcomes && value.outcomes.length)
        root.appendChild(el('div', 'note', value.outcomes.length + ' voucher(s) in this batch.'));
      linkButtons((value.consoleLinks || []).map(function (l) { return { label: 'in console ›', url: l.url }; }).slice(0, 1), root);
    } else {
      if (!value.consoleLinks || !value.consoleLinks.length) { resize(); return; }
      head.appendChild(el('span', '', 'OctaP console'));
      root.appendChild(head);
      // Only what the answer is about: a card per member, a button per other record. A page link (Members
      // page…) shows only when the answer names no record.
      var rest = memberCards(value, value.consoleLinks);
      var shownMembers = rest.length < value.consoleLinks.length;
      var records = rest.filter(function (l) { return !/ page$/.test(l.label); });
      linkButtons(shownMembers || records.length ? records : rest, root);
    }
    resize();
  }
  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    if (msg.id != null && pending[msg.id] && (msg.result !== undefined || msg.error)) {
      var p = pending[msg.id]; delete pending[msg.id];
      if (msg.error) p.reject(new Error(msg.error.message || 'Request failed')); else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'ui/notifications/tool-result') render(valueOf(msg.params));
    if (msg.method === 'ui/notifications/host-context-changed' && msg.params && msg.params.theme)
      document.documentElement.classList.toggle('dark', msg.params.theme === 'dark');
    if (msg.method === 'ui/resource-teardown' && msg.id != null) send({ jsonrpc: '2.0', id: msg.id, result: {} });
  });
  request('ui/initialize', { appInfo: { name: 'OctaP card', version: '1.0.0' }, appCapabilities: {}, protocolVersion: '2026-01-26' })
    .then(function (result) {
      var theme = result && result.hostContext && result.hostContext.theme;
      document.documentElement.classList.toggle('dark', theme === 'dark');
      notify('ui/notifications/initialized');
      resize();
    })
    .catch(function () { notify('ui/notifications/initialized'); });
})();
</script>
</body>
</html>
`;

/** Registers the card resource. Call it only where answers carry console links (`consoleLinks`). */
export function registerConsoleCard(server: McpServer) {
  server.registerResource(
    'octap-card',
    CARD_URI,
    {
      title: 'OctaP card',
      description: 'Buttons that open the OctaP console, and Confirm/Cancel for a prepared change',
      mimeType: CARD_MIME_TYPE,
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: CARD_MIME_TYPE, text: CARD_HTML, _meta: { ui: { prefersBorder: true } } }],
    }),
  );
}
