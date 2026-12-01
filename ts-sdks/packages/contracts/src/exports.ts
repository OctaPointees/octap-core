/**
 * CSV exports: the organization's data as a file, for the console and, through a download link, the
 * MCP assistant. `GET /v1/console/organizations/{organizationId}/exports/{dataset}.csv` streams the file
 * to a signed-in user; `POST …/exports` returns a link to it, for 5 minutes, used once.
 *
 * Every file is UTF-8 with a byte order mark (so Excel reads Vietnamese names), comma-separated with
 * RFC 4180 quoting, dates as ISO 8601 in the organization's time zone, and text cells that start
 * with `=`, `+`, `-`, `@` or a control character prefixed with `'` so a spreadsheet never runs them as a
 * formula. Every export is recorded in the organization's audit log (`export.<dataset>`).
 */
export type ExportDataset = 'transactions' | 'members' | 'vouchers' | 'program-report' | 'audit-log';

/**
 * Filters, by dataset. `from`/`to` (ISO 8601 with an offset; default the last 30 days, at most 366)
 * apply to every dataset except `members`. `transactions` also takes `type`, `status` and `memberId`;
 * `audit-log` takes `action` (exact, or a prefix ending in `.`).
 */
export interface ExportQuery {
  from?: string;
  to?: string;
  type?: string;
  status?: string;
  memberId?: string;
  action?: string;
}

/** `POST /v1/console/organizations/{organizationId}/exports`. */
export interface ExportLinkInput extends ExportQuery {
  dataset: ExportDataset;
}

/** A download link: anyone holding it downloads the file once, within 5 minutes, as the user who asked. */
export interface ExportLink {
  dataset: ExportDataset;
  url: string;
  expiresAt: string;
  /** Rows the file holds, counted when the link was made. */
  rows: number;
}
