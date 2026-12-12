import { Injectable, Logger } from '@nestjs/common';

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

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * Looks up a company's registered name and address by its tax ID, through VietQR's public API
 * (data from the General Department of Taxation's site). `found: false` when the register has no
 * such tax ID; `null` when the lookup could not be made (network, timeout, an unexpected answer).
 */
@Injectable()
export class BusinessRegistryClient {
  private readonly logger = new Logger(BusinessRegistryClient.name);

  async lookup(taxId: string): Promise<{ found: true; business: RegisteredBusiness } | { found: false } | null> {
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
