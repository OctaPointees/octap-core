import type { Locale } from './locale.js';
import { LOGO_CID } from './logo.js';

/** Text with parts that stand out: a business's name, an address. */
export type RichText = ReadonlyArray<string | { strong: string }>;

/** What every OctaP email says around its main part (a code, or a button). */
interface EmailFrame {
  locale: Locale;
  subject: string;
  /** The line an inbox shows after the subject. */
  preheader: string;
  eyebrow: string;
  heading: string;
  lead: RichText;
  /** After the main part. */
  paragraphs: readonly string[];
  /** A small line under them, such as when it was asked for. */
  meta?: RichText;
  notes: ReadonlyArray<{ tone: 'ok' | 'warn'; strong?: string; text: string }>;
  footer: RichText;
}

/** What a verification-code email says; `renderCodeEmail` lays it out. */
export interface CodeEmailContent extends EmailFrame {
  code: string;
  /** Under the code: how long it lasts. */
  codeMeta: string;
}

/** An email that asks the reader to open a link (an invitation); `renderActionEmail` lays it out. */
export interface ActionEmailContent extends EmailFrame {
  action: { label: string; url: string };
  /** Under the button, before the link written out for a reader whose client hides the button. */
  linkHint: string;
}

/** OctaP's colors and type, from the customer sign-in page (`octap-light`). */
const INK = '#1a1523';
const MUTED = '#5f5b66';
const LINE = '#e9e6e1';
const PRIMARY = '#9f0261';
const PRIMARY_SOFT = '#fbe7f1';
const PRIMARY_DEEP = '#7a014a';
const GROUND = '#f6f4f1';
// Helvetica first where Manrope doesn't load (Gmail): Arial stands in for it on Windows.
const SANS = "'Manrope', Helvetica, Arial, -apple-system, 'Segoe UI', Roboto, sans-serif";
const MONO = "'JetBrains Mono', ui-monospace, 'Cascadia Code', Consolas, 'Courier New', monospace";

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

const rich = (parts: RichText) =>
  parts
    .map((part) =>
      typeof part === 'string'
        ? escapeHtml(part)
        : `<strong style="color:${INK};font-weight:700">${escapeHtml(part.strong)}</strong>`,
    )
    .join('');

const NOTE_TONES = {
  ok: { glyph: '&#10003;', color: '#15803d', background: '#dcfce7' },
  warn: { glyph: '!', color: '#dc2626', background: '#fef2f2' },
} as const;

/** A verification-code email: the code large, in a soft panel, split 3 + 3 to read. */
export function renderCodeEmail(content: CodeEmailContent): string {
  const code = /^\d{6}$/.test(content.code)
    ? `<span>${content.code.slice(0, 3)}</span><span style="padding-left:16px">${content.code.slice(3)}</span>`
    : escapeHtml(content.code);
  return renderFrame(
    content,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px"><tr>
<td align="center" style="background:${PRIMARY_SOFT};border-radius:12px;padding:28px 24px 22px">
<div class="code" style="font:500 40px/1 ${MONO};letter-spacing:0.18em;color:${INK}">${code}</div>
<div style="margin-top:12px;font:700 13px/1.4 ${SANS};color:${PRIMARY_DEEP}">${escapeHtml(content.codeMeta)}</div>
</td></tr></table>`,
  );
}

/**
 * An email with one button (an invitation): a table button, which Outlook draws too, and the link
 * written out under it. Only an https link (http for a local console) is accepted.
 */
export function renderActionEmail(content: ActionEmailContent): string {
  const url = new URL(content.action.url);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('An email link must be http(s)');
  const href = escapeHtml(url.href);
  return renderFrame(
    content,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:28px"><tr>
<td align="center" bgcolor="${PRIMARY}" style="background:${PRIMARY};border-radius:10px">
<a href="${href}" target="_blank" style="display:inline-block;padding:14px 28px;font:700 15px/1.2 ${SANS};color:#ffffff;text-decoration:none;border-radius:10px">${escapeHtml(content.action.label)}</a>
</td></tr></table>
<p style="margin:20px 0 0;font:400 13px/1.5 ${SANS};color:${MUTED}">${escapeHtml(content.linkHint)}</p>
<p style="margin:6px 0 0;font:400 13px/1.5 ${SANS};word-break:break-all"><a href="${href}" target="_blank" style="color:${PRIMARY_DEEP};text-decoration:underline">${href}</a></p>`,
  );
}

/**
 * An OctaP email as HTML that mail clients render: tables and inline styles, no script, no SVG
 * (Gmail drops it), light only. The logo is an inline image (`cid:`) sent with the email, so nothing
 * is fetched from a server Core doesn't control. Every text is escaped; `main` is built escaped.
 */
function renderFrame(content: EmailFrame, main: string): string {
  const paragraphs = content.paragraphs
    .map((text) => `<p style="margin:20px 0 0;font:400 15px/1.65 ${SANS};color:${MUTED}">${escapeHtml(text)}</p>`)
    .join('');
  const meta = content.meta
    ? `<p style="margin:16px 0 0;font:400 13px/1.5 ${SANS};color:${MUTED}">${rich(content.meta)}</p>`
    : '';
  const notes = content.notes
    .map((note, index) => {
      const tone = NOTE_TONES[note.tone];
      const strong = note.strong
        ? `<strong style="color:${INK};font-weight:700">${escapeHtml(note.strong)}</strong> `
        : '';
      return `<tr><td valign="top" style="padding:${index ? '12px' : '0'} 10px 0 0;width:18px"><div style="width:18px;height:18px;border-radius:9px;background:${tone.background};color:${tone.color};font:700 11px/18px ${SANS};text-align:center">${tone.glyph}</div></td><td valign="top" style="padding:${index ? '12px' : '0'} 0 0;font:400 13px/1.55 ${SANS};color:${MUTED}">${strong}${escapeHtml(note.text)}</td></tr>`;
    })
    .join('');

  return `<!doctype html>
<html lang="${content.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(content.subject)}</title>
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500&amp;family=Manrope:wght@400;700;800&amp;display=swap" rel="stylesheet">
<style>
@media (max-width:620px){.card{width:100%!important}.pad{padding-left:24px!important;padding-right:24px!important}.code{font-size:32px!important}}
</style>
<!--[if mso]><style>body,table,td,p,h1,div,strong{font-family:Helvetica,Arial,sans-serif!important}.code{font-family:Consolas,'Courier New',monospace!important}</style><![endif]-->
</head>
<body style="margin:0;padding:0;background:${GROUND}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escapeHtml(content.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${GROUND}">
<tr><td align="center" style="padding:32px 12px">
<table role="presentation" class="card" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;background:#ffffff;border:1px solid ${LINE};border-radius:12px;border-collapse:separate">
<tr><td class="pad" style="padding:20px 40px;border-bottom:1px solid ${LINE}">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td width="28" valign="middle"><img src="cid:${LOGO_CID}" width="28" height="28" alt="" style="display:block;border:0;width:28px;height:28px"></td>
<td style="padding-left:10px;font:700 15px/1 ${SANS};color:${INK}">OctaP</td>
</tr></table>
</td></tr>
<tr><td class="pad" style="padding:40px 40px 32px">
<p style="margin:0;font:700 12px/1.4 ${SANS};letter-spacing:0.08em;text-transform:uppercase;color:${PRIMARY}">${escapeHtml(content.eyebrow)}</p>
<h1 style="margin:12px 0 0;font:800 26px/1.2 ${SANS};letter-spacing:-0.02em;color:${INK}">${escapeHtml(content.heading)}</h1>
<p style="margin:20px 0 0;font:400 15px/1.65 ${SANS};color:${MUTED}">${rich(content.lead)}</p>
${main}
${paragraphs}${meta}
</td></tr>
<tr><td class="pad" style="padding:0 40px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid ${LINE}"><tr><td style="padding:20px 0 24px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${notes}</table>
</td></tr></table>
</td></tr>
<tr><td class="pad" style="padding:20px 40px 24px;background:#faf9f7;border-top:1px solid ${LINE};border-radius:0 0 12px 12px;font:400 12px/1.6 ${SANS};color:${MUTED}">${rich(content.footer)}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}
