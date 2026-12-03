import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { registerRead } from './tool-kit.js';

interface RequestOptions {
  signal?: AbortSignal;
}

export type ExportDatasetName = 'transactions' | 'members' | 'vouchers' | 'program-report' | 'audit-log';

/** Core's answer to `POST …/exports` (`ExportLink` in `@octap/contracts`). */
export interface ExportLinkView {
  dataset: string;
  url: string;
  expiresAt: string;
  rows: number;
}

export interface ExportRequest {
  dataset: ExportDatasetName;
  from?: string;
  to?: string;
  type?: string;
  status?: string;
  memberId?: string;
  action?: string;
}

/** Core's background export (`ExportJob` in `@octap/contracts`), the fields the tools use. */
export interface ExportJobView {
  id: string;
  dataset: string;
  status: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED';
  rows: number;
  error: string | null;
  expiresAt: string | null;
}

/** A one-time Core link to a ready job's file (`ExportJobLink`). */
export interface ExportJobLinkView {
  jobId: string;
  url: string;
  expiresAt: string;
}

/** The console client has them (`serve-http`); the API-key client doesn't. */
export interface ExportReads {
  createExportLink(request: ExportRequest, options?: RequestOptions): Promise<ExportLinkView>;
  startExportJob(request: ExportRequest, options?: RequestOptions): Promise<ExportJobView>;
  getExportJob(jobId: string, options?: RequestOptions): Promise<ExportJobView>;
  createExportJobLink(jobId: string, options?: RequestOptions): Promise<ExportJobLinkView>;
}

/** Core refused a streamed export as too large (`EXPORT_TOO_LARGE` in `@octap/contracts`). */
function isTooLarge(error: unknown): boolean {
  const body = (error as { responseBody?: unknown } | null)?.responseBody;
  return typeof body === 'object' && body !== null && (body as { error?: unknown }).error === 'EXPORT_TOO_LARGE';
}

const DATE = z
  .string()
  .datetime({ offset: true })
  .describe("ISO 8601 with an offset. Use the organization's time zone (get_connection)");

/**
 * `export_csv`: a download link for the organization's data as a CSV file, never the file itself. The
 * file can hold thousands of rows and members' contact details: it goes to the user, not into the
 * conversation. Core checks the persona per dataset (members and the audit log are an Owner's) and
 * records every export in the audit log. A file over Core's streaming limit becomes a background job
 * (OCT-402): the answer then carries its id, and `get_export` gives the link once it is ready.
 *
 * Every link is a one-time Core URL that checks the user's access when opened, never a storage URL.
 */
export function registerExportTools(server: McpServer, core: Partial<ExportReads>, allowed: ReadonlySet<string>) {
  const canJob =
    typeof core.startExportJob === 'function' &&
    typeof core.getExportJob === 'function' &&
    typeof core.createExportJobLink === 'function';
  if (allowed.has('export_csv') && typeof core.createExportLink === 'function') {
    const createLink = core.createExportLink.bind(core);
    const startJob = canJob ? core.startExportJob!.bind(core) : undefined;
    registerRead(server, 'export_csv', {
      description:
        "Make a download link for the organization's data as a CSV file: transactions (filter by type, status, " +
        'member), members (Owner only: contact details and lifetime points), vouchers (claims), program-report ' +
        '(points per day) or audit-log (Owner only, filter by action). Dates default to the last 30 days, at ' +
        'most 366. Give the user the link and say it works once, for 5 minutes. A file over 100,000 rows is ' +
        'made in the background instead: the answer has a jobId and no url; tell the user it is being ' +
        'prepared, then call get_export with the jobId. Never read, paste or summarize the file; for numbers, ' +
        'use the summary tools instead.',
      input: z
        .object({
          dataset: z.enum(['transactions', 'members', 'vouchers', 'program-report', 'audit-log']),
          from: DATE.optional(),
          to: DATE.optional(),
          type: z.enum(['ADJUSTMENT', 'EARN', 'EXPIRY', 'REDEEM', 'REVERSAL', 'TRANSFER']).optional(),
          status: z.enum(['CONFIRMED', 'FAILED', 'PENDING', 'REVERSED']).optional(),
          memberId: z.string().uuid().optional().describe('From find_member'),
          action: z
            .string()
            .regex(/^[a-z_.]{1,100}$/)
            .optional()
            .describe('Audit action, exact or a prefix ending in ".", e.g. "voucher."'),
        })
        .strict(),
      output: z.object({
        dataset: z.string(),
        url: z.string().optional().describe('Give this to the user as is'),
        expiresAt: z.string().optional(),
        rows: z.number(),
        jobId: z.string().optional().describe('Set when the file is made in the background: pass it to get_export'),
        status: z.string().optional(),
      }),
      run: async (args, signal) => {
        const request = Object.fromEntries(
          Object.entries(args).filter(([, value]) => value !== undefined),
        ) as unknown as ExportRequest;
        try {
          const link = await createLink(request, { signal });
          return { dataset: link.dataset, url: link.url, expiresAt: link.expiresAt, rows: link.rows };
        } catch (error) {
          if (!startJob || !isTooLarge(error)) throw error;
          const job = await startJob(request, { signal });
          return { dataset: job.dataset, rows: job.rows, jobId: job.id, status: job.status };
        }
      },
    });
  }

  if (!allowed.has('get_export') || !canJob) return;
  const getJob = core.getExportJob!.bind(core);
  const jobLink = core.createExportJobLink!.bind(core);
  registerRead(server, 'get_export', {
    description:
      'Check a background CSV export that export_csv started. While QUEUED or RUNNING, tell the user it is ' +
      'still being prepared. Once READY, the answer has a download link that works once, for 5 minutes: give ' +
      'it to the user as is. The file is kept for a day (EXPIRED after). Never read, paste or summarize the file.',
    input: z.object({ jobId: z.string().uuid().describe('From export_csv') }).strict(),
    output: z.object({
      jobId: z.string(),
      dataset: z.string(),
      status: z.string(),
      rows: z.number(),
      url: z.string().optional().describe('Give this to the user as is'),
      linkExpiresAt: z.string().optional(),
      fileExpiresAt: z.string().nullable(),
      error: z.string().nullable(),
    }),
    run: async ({ jobId }, signal) => {
      const job = await getJob(jobId, { signal });
      const base = {
        jobId: job.id,
        dataset: job.dataset,
        status: job.status,
        rows: job.rows,
        fileExpiresAt: job.expiresAt,
        error: job.error,
      };
      if (job.status !== 'READY') return base;
      const link = await jobLink(job.id, { signal });
      return { ...base, url: link.url, linkExpiresAt: link.expiresAt };
    },
  });
}
