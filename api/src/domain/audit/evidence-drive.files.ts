import type {
  EvidenceAuditFact,
  EvidenceBundle,
  EvidenceLedgerFact,
  EvidenceManifest,
  EvidenceVoucherFact,
} from '@octap/contracts';
import { canonicalJson, sectionOf, sha256Hex, suiscanTransactionUrl } from '@octap/verify';
import type { EvidencePeriodRow } from '#infra/db/repositories/evidence.repository.js';
import type { BuiltPeriod } from './evidence-builder.service.js';

export interface DriveFile {
  name: string;
  mimeType: string;
  content: Uint8Array;
}

const DAY_MS = 86_400_000;
const encode = (text: string) => new TextEncoder().encode(text);

/** A period's folder name: its UTC day, or day and time when periods are shorter than a day (a demo). */
export function periodFolderName(period: Pick<EvidencePeriodRow, 'periodStart' | 'periodEnd'>): string {
  const iso = period.periodStart.toISOString();
  if (period.periodEnd.getTime() - period.periodStart.getTime() >= DAY_MS) return iso.slice(0, 10);
  return `${iso.slice(0, 10)} ${iso.slice(11, 16).replace(':', '.')} UTC`;
}

/**
 * The files of one sealed period in the Owner's Drive. Each file that carries evidence is written
 * byte for byte so that a standard SHA-256, on any computer, gives the hash that is sealed:
 * - `summary.json`: the manifest as sealed, in canonical JSON. Its SHA-256 is the seal's
 *   `manifest_hash` on Sui.
 * - `points.jsonl`, `activity.jsonl`, `vouchers.jsonl`: the facts, one canonical JSON line each. Each
 *   one's SHA-256 is its section's `sha256` in the summary (`ledger`, `audit`, `vouchers`).
 * - `evidence.json`: the bundle, for `npx @octap/verify`.
 * - CSV files to read the same records in Excel, and `README.txt` on checking them without OctaP.
 *
 * Throws unless the rebuilt facts give exactly the sealed hashes: only sealed data is ever saved.
 */
export function periodFiles(input: {
  organizationName: string;
  period: EvidencePeriodRow;
  built: BuiltPeriod;
  manifest: EvidenceManifest;
  bundle: EvidenceBundle;
}): DriveFile[] {
  const { period, built, manifest, bundle } = input;
  const summary = canonicalJson(manifest);
  if (sha256Hex(summary) !== period.manifestHash) {
    throw new Error(`evidence period ${period.id}: the summary does not give the sealed hash`);
  }
  type Fact = EvidenceLedgerFact | EvidenceAuditFact | EvidenceVoucherFact;
  const sections: Array<[string, string, string, readonly Fact[], { sha256: string }]> = [
    ['points.jsonl', 'points.csv', 'ledger', built.ledger, manifest.ledger],
    ['activity.jsonl', 'activity.csv', 'audit', built.audit, manifest.audit],
  ];
  if ('vouchers' in manifest && built.vouchers)
    sections.push(['vouchers.jsonl', 'vouchers.csv', 'vouchers', built.vouchers, manifest.vouchers]);

  const files: DriveFile[] = [
    { name: 'README.txt', mimeType: 'text/plain', content: encode(readme(input, sections.length === 3)) },
    { name: 'points.csv', mimeType: 'text/csv', content: encode(csv(POINT_COLUMNS, built.ledger)) },
    { name: 'activity.csv', mimeType: 'text/csv', content: encode(csv(ACTIVITY_COLUMNS, built.audit)) },
  ];
  if (built.vouchers) {
    files.push({ name: 'vouchers.csv', mimeType: 'text/csv', content: encode(csv(VOUCHER_COLUMNS, built.vouchers)) });
  }
  files.push({ name: 'summary.json', mimeType: 'application/json', content: encode(summary) });
  for (const [jsonl, , section, facts, sealed] of sections) {
    const lines = facts.map((fact) => `${canonicalJson(fact)}\n`).join('');
    if (sectionOf(facts).sha256 !== sealed.sha256) {
      throw new Error(`evidence period ${period.id}: ${section} does not give its sealed hash`);
    }
    files.push({ name: jsonl, mimeType: 'application/x-ndjson', content: encode(lines) });
  }
  files.push({
    name: 'evidence.json',
    mimeType: 'application/json',
    content: encode(`${JSON.stringify(bundle, null, 2)}\n`),
  });
  return files;
}

type Column<T> = [header: string, value: (row: T) => unknown];

const POINT_COLUMNS: Column<EvidenceLedgerFact>[] = [
  ['Confirmed at (UTC)', (f) => f.confirmedAt],
  ['Type', (f) => f.type],
  ['Points', (f) => f.pointsAmount],
  ['Purchase amount', (f) => f.purchaseAmount],
  ['Member ID', (f) => f.memberId],
  ['Receipt', (f) => f.receiptReference],
  ['Reverses transaction', (f) => f.reversesTransactionId],
  ['Transaction ID', (f) => f.id],
  ['Sui transaction', (f) => f.digest],
];

const VOUCHER_COLUMNS: Column<EvidenceVoucherFact>[] = [
  ['Confirmed at (UTC)', (f) => f.confirmedAt],
  ['Kind', (f) => f.kind],
  ['Voucher ID', (f) => f.voucherId],
  ['Voucher copy ID', (f) => f.voucherCopyId],
  ['Member ID', (f) => f.memberId],
  ['Points transaction', (f) => f.transactionId],
  ['Sui transaction', (f) => f.digest],
];

const ACTIVITY_COLUMNS: Column<EvidenceAuditFact>[] = [
  ['Occurred at (UTC)', (f) => f.occurredAt],
  ['Actor type', (f) => f.actorType],
  ['Actor ID', (f) => f.actorId],
  ['Action', (f) => f.action],
  ['Target type', (f) => f.targetType],
  ['Target ID', (f) => f.targetId],
  ['Request ID', (f) => f.requestId],
  ['Changes', (f) => (f.changes ? JSON.stringify(f.changes) : null)],
];

/**
 * CSV for Excel: UTF-8 with a byte order mark (so Vietnamese shows right), CRLF lines. A text cell
 * that would start a formula is prefixed with `'`: the CSV is for reading, the JSONL files are the
 * evidence.
 */
export function csv<T>(columns: Column<T>[], rows: readonly T[]): string {
  const cell = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number') return String(value);
    let text = String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [columns.map(([header]) => cell(header)).join(',')];
  for (const row of rows) lines.push(columns.map(([, value]) => cell(value(row))).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function readme(
  input: { organizationName: string; period: EvidencePeriodRow; bundle: EvidenceBundle },
  withVouchers: boolean,
): string {
  const { organizationName, period, bundle } = input;
  const seal = bundle.seal;
  const files = [
    '- points.csv, activity.csv' + (withVouchers ? ', vouchers.csv' : '') + ': the records, to open in Excel.',
    '- summary.json: the summary that was sealed on the Sui blockchain.',
    '- points.jsonl, activity.jsonl' +
      (withVouchers ? ', vouchers.jsonl' : '') +
      ': the same records, exactly as they were sealed.',
    '- evidence.json: all of the above in one file, for the checking tool.',
  ];
  return [
    `OctaP sealed records: ${organizationName}`,
    `Period: ${period.periodStart.toISOString()} to ${period.periodEnd.toISOString()} (UTC)`,
    '',
    'WHAT IS IN THIS FOLDER',
    ...files,
    '',
    'CHECK THESE RECORDS WITHOUT OCTAP',
    'Nothing below uses OctaP: the seal is read from the public Sui blockchain, and the',
    'fingerprint (SHA-256) is computed on your own computer.',
    '',
    '1. Open the seal on Sui, on a public explorer:',
    `   ${suiscanTransactionUrl(seal.network, seal.transactionDigest)}`,
    `   In its EvidenceSealed event (from package ${seal.packageId}), note manifest_hash.`,
    '',
    '2. Compute the SHA-256 of summary.json in this folder.',
    '   Windows (PowerShell, in this folder):',
    '     $h = [Security.Cryptography.SHA256]::Create().ComputeHash([IO.File]::ReadAllBytes("$PWD\\summary.json"))',
    "     [Convert]::ToBase64String($h); ([BitConverter]::ToString($h) -replace '-').ToLower()",
    '   Mac or Linux:',
    '     openssl dgst -sha256 -binary summary.json | base64',
    '     shasum -a 256 summary.json',
    '   Each prints the same fingerprint twice: as base64, then as hex.',
    '',
    '3. It must be the same as manifest_hash (an explorer may show it as base64 or as hex).',
    '   If it is, summary.json is exactly what was sealed, and nobody has changed it since.',
    '',
    '4. summary.json lists a sha256 for each records file: "ledger" is points.jsonl, "audit" is',
    '   activity.jsonl' + (withVouchers ? ', "vouchers" is vouchers.jsonl' : '') + '. Compute each one the same way',
    '   (hex: shasum -a 256 points.jsonl). Each must match.',
    '',
    'Or, with Node.js: npx @octap/verify evidence.json',
    'It does all of the above. history.json, in the folder above, lets it check every period',
    'at once: npx @octap/verify history history.json',
    '',
  ].join('\r\n');
}
