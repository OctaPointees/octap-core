import { Injectable } from '@nestjs/common';

/** SePay's API v2, live. Test mode uses `https://userapi-sandbox.sepay.vn/v2` with a sandbox token. */
export const SEPAY_API_DEFAULT_BASE_URL = 'https://userapi.sepay.vn/v2';
/** SePay allows 3 requests a second; one every 400 ms stays under it. */
const PAGE_SPACING_MS = 400;
const PER_PAGE = 100;
/** A 429 is waited out this many times before the pass gives up. */
const MAX_RATE_LIMIT_RETRIES = 3;

/** One transaction as SePay's `GET /v2/transactions` lists it; the fields reconciliation reads. */
export interface SepayApiTransaction {
  id: string;
  /** Vietnam time, `YYYY-MM-DD HH:mm:ss`, without a zone. */
  transaction_date: string;
  account_number: string;
  transfer_type: 'in' | 'out';
  amount_in: number;
  amount_out: number;
  transaction_content: string;
  reference_number: string | null;
  code: string | null;
  bank_brand_name: string;
  [field: string]: unknown;
}

interface SepayListResponse {
  data?: SepayApiTransaction[];
  meta?: { pagination?: { has_more?: boolean } };
}

/** `Date` as SePay writes dates: Vietnam time (UTC+7), `YYYY-MM-DD HH:mm:ss`. */
export function sepayDate(at: Date): string {
  return new Date(at.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * SePay's API (OCT-330 part 3), for the daily reconciliation: lists what came into the account, so a
 * transfer whose webhook never arrived is still found. Off unless `SEPAY_API_TOKEN` is set.
 * Imported by `worker.module.ts` only: the HTTP process never calls SePay.
 */
@Injectable()
export class SepayApiClient {
  /** Replaceable in tests, like the HTTP call. */
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  fetch: typeof fetch = (input, init) => fetch(input, init);

  get enabled(): boolean {
    return Boolean(this.token);
  }

  private get token(): string | undefined {
    return process.env.SEPAY_API_TOKEN?.trim() || undefined;
  }

  private get baseUrl(): string {
    return (process.env.SEPAY_API_BASE_URL?.trim() || SEPAY_API_DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  /**
   * The money that came in between `from` and `to` whose content holds `search` (the payment code
   * prefix), oldest first, every page. Pages are spaced to stay within SePay's rate limit, and a 429
   * waits the `Retry-After` it gives.
   */
  async listIncoming(params: { from: Date; to: Date; search: string }): Promise<SepayApiTransaction[]> {
    const all: SepayApiTransaction[] = [];
    for (let page = 1; ; page += 1) {
      if (page > 1) await this.sleep(PAGE_SPACING_MS);
      const query = new URLSearchParams({
        transfer_type: 'in',
        q: params.search,
        transaction_date_from: sepayDate(params.from),
        transaction_date_to: sepayDate(params.to),
        transaction_date_sort: 'asc',
        per_page: String(PER_PAGE),
        page: String(page),
      });
      const body = await this.get(`/transactions?${query}`);
      all.push(...(body.data ?? []));
      if (!body.meta?.pagination?.has_more) return all;
    }
  }

  private async get(path: string): Promise<SepayListResponse> {
    for (let attempt = 0; ; attempt += 1) {
      const res = await this.fetch(`${this.baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
      });
      if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const seconds = Number(res.headers.get('retry-after'));
        await this.sleep(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000);
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new Error(`SePay GET ${path.split('?')[0]} answered ${res.status}: ${text.slice(0, 300)}`);
      return JSON.parse(text) as SepayListResponse;
    }
  }
}
