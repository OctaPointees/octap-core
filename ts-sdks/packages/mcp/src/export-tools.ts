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

/** The console client has it (`serve-http`); the API-key client doesn't. */
export interface ExportReads {
  createExportLink(request: ExportRequest, options?: RequestOptions): Promise<ExportLinkView>;
}

const DATE = z
  .string()
  .datetime({ offset: true })
  .describe("ISO 8601 with an offset. Use the organization's time zone (get_connection)");

/**
 * `export_csv`: a download link for the organization's data as a CSV file, never the file itself. The
 * file can hold thousands of rows and members' contact details: it goes to the user, not into the
 * conversation. Core checks the persona per dataset (members and the audit log are an Owner's) and
 * records every export in the audit log.
 */
export function registerExportTools(server: McpServer, core: Partial<ExportReads>, allowed: ReadonlySet<string>) {
  if (!allowed.has('export_csv') || typeof core.createExportLink !== 'function') return;
  const createLink = core.createExportLink.bind(core);
  registerRead(server, 'export_csv', {
    description:
      "Make a download link for the organization's data as a CSV file: transactions (filter by type, status, " +
      'member), members (Owner only: contact details and lifetime points), vouchers (claims), program-report ' +
      '(points per day) or audit-log (Owner only, filter by action). Dates default to the last 30 days, at ' +
      'most 366. Give the user the link and say it works once, for 5 minutes. Never read, paste or summarize ' +
      'the file; for numbers, use the summary tools instead.',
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
      url: z.string().describe('Give this to the user as is'),
      expiresAt: z.string(),
      rows: z.number(),
    }),
    run: async (args, signal) => {
      const link = await createLink(
        Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined)) as unknown as ExportRequest,
        { signal },
      );
      return { dataset: link.dataset, url: link.url, expiresAt: link.expiresAt, rows: link.rows };
    },
  });
}
