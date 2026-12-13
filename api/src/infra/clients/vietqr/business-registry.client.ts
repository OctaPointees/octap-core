import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';

/** A business as the national tax register lists it, by tax ID (MST). */
export interface RegisteredBusiness {
  taxId: string;
  /** The registered name, as the tax office writes it. */
  name: string;
  internationalName: string | null;
  shortName: string | null;
  address: string | null;
  /** The tax office's own words for its state, e.g. `NNT đang hoạt động`. */
  status: string | null;
}

/** VietQR's public lookup of the tax office's register: no key, a JSON answer per tax ID. */
const LOOKUP_URL = 'https://api.vietqr.io/v2/business';
const TIMEOUT_MS = 8_000;

/**
 * Answers are kept in Redis: a company the register listed is served from there for a day without
 * asking again, and for 30 days when the register can't be reached (it changes slowly, and the form's
 * lookup and the application are minutes apart). A tax ID it lacked is kept an hour, never as a
 * fallback: a new company shows up soon after it registers.
 */
const FRESH_MS = 24 * 3_600_000;
const KEEP_FOUND_SECONDS = 30 * 86_400;
const KEEP_MISSING_SECONDS = 3_600;
const cacheKey = (taxId: string) => `business-register:${taxId}`;

type Lookup = { found: true; business: RegisteredBusiness } | { found: false };
interface Cached {
  result: Lookup;
  /** When the register gave this answer (ms since the epoch). */
  at: number;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * Looks up a company's registered name and address by its tax ID, through VietQR's public API
 * (data from the General Department of Taxation's site). `found: false` when the register has no
 * such tax ID; `null` when the lookup could not be made (network, timeout, an unexpected answer).
 */
@Injectable()
export class BusinessRegistryClient {
  private readonly logger = new Logger(BusinessRegistryClient.name);

  constructor(@Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis) {}

  /**
   * The register's answer, from the cache while fresh; `null` only when the register can't be reached
   * and no answer for this tax ID is kept. Redis being down only means asking the register each time.
   */
  async lookup(taxId: string): Promise<Lookup | null> {
    const cached = await this.cached(taxId);
    if (cached && Date.now() - cached.at < FRESH_MS) return cached.result;
    const live = await this.ask(taxId);
    if (live) {
      await this.keep(taxId, live);
      return live;
    }
    if (cached?.result.found) {
      this.logger.warn(`Tax register unreachable: using its answer from ${new Date(cached.at).toISOString()}`);
      return cached.result;
    }
    return null;
  }

  private async cached(taxId: string): Promise<Cached | null> {
    if (!this.redis) return null;
    try {
      const raw = await this.redis.get(cacheKey(taxId));
      return raw ? (JSON.parse(raw) as Cached) : null;
    } catch {
      return null;
    }
  }

  private async keep(taxId: string, result: Lookup) {
    if (!this.redis) return;
    try {
      const value: Cached = { result, at: Date.now() };
      await this.redis.set(
        cacheKey(taxId),
        JSON.stringify(value),
        'EX',
        result.found ? KEEP_FOUND_SECONDS : KEEP_MISSING_SECONDS,
      );
    } catch {
      // Not kept: the next lookup asks the register again.
    }
  }

  /** One request to the register: `null` when it could not be made or gave an unexpected answer. */
  private async ask(taxId: string): Promise<Lookup | null> {
    let response: Response;
    try {
      response = await fetch(`${LOOKUP_URL}/${encodeURIComponent(taxId)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.warn(`Tax ID lookup failed: ${(error as Error).message}`);
      return null;
    }
    if (!response.ok) {
      this.logger.warn(`Tax ID lookup answered HTTP ${response.status}`);
      return null;
    }
    const body = (await response.json().catch(() => null)) as { code?: unknown; data?: unknown } | null;
    if (body?.code === '51') return { found: false };
    const data = body?.code === '00' ? (body.data as Record<string, unknown> | null) : null;
    const name = text(data?.name);
    if (!data || !name) {
      this.logger.warn(`Tax ID lookup gave an unexpected answer (code ${String(body?.code)})`);
      return null;
    }
    return {
      found: true,
      business: {
        taxId: text(data.id) ?? taxId,
        name,
        internationalName: text(data.internationalName),
        shortName: text(data.shortName),
        address: text(data.address),
        status: text(data.status),
      },
    };
  }
}
