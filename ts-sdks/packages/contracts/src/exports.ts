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

/**
 * A file over the streaming limit (100,000 rows) is refused with a 400 whose `error` is this code; send
 * the same request as a background export job instead (`POST …/export-jobs`, OCT-402).
 */
export const EXPORT_TOO_LARGE = 'EXPORT_TOO_LARGE';
/** The most rows a background export job may hold. */
export const EXPORT_JOB_MAX_ROWS = 2_000_000;
/** How long a finished job's file is kept, in hours; afterwards the job is `EXPIRED`. */
export const EXPORT_JOB_RETENTION_HOURS = 24;

/**
 * `QUEUED` until a worker picks it up, `RUNNING` while it writes the file, then `READY` (download it
 * until `expiresAt`), `FAILED` (`error` says why; nothing is kept) or `EXPIRED` (the file is gone).
 */
export type ExportJobStatus = 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED';

/** `POST /v1/console/organizations/{organizationId}/export-jobs`: the same body as an export link. */
export type ExportJobInput = ExportLinkInput;

/** A background export (OCT-402): a file over the streaming limit, kept for a day once written. */
export interface ExportJob {
  id: string;
  dataset: ExportDataset;
  /** The filters it was asked with, checked: `from` and `to` filled in. */
  filters: Record<string, string>;
  status: ExportJobStatus;
  /** Rows counted when it was asked for; the exact count once `READY`. */
  rows: number;
  /** Bytes, once `READY`. */
  sizeBytes: number | null;
  /** SHA-256 of the file, hex, once `READY`. */
  sha256: string | null;
  /** The download file name, e.g. `octap-transactions-2026-12-02.csv`. */
  filename: string;
  /** Why it failed, when `FAILED`. */
  error: string | null;
  requestedBy: { id: string; name: string | null } | null;
  createdAt: string;
  finishedAt: string | null;
  /** When the file is deleted, once `READY`. */
  expiresAt: string | null;
}

export interface ExportJobPage {
  items: ExportJob[];
}

/**
 * A one-time link to a `READY` job's file, for 5 minutes, for the MCP assistant: opening it checks the
 * user's access again and redirects to the file. Never a storage URL.
 */
export interface ExportJobLink {
  jobId: string;
  url: string;
  expiresAt: string;
}
