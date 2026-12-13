import { Injectable } from '@nestjs/common';
import type {
  EvidenceArchiveAnchor,
  EvidenceAuditFact,
  EvidenceBundle,
  EvidenceHistory,
  EvidenceLedgerFact,
  EvidenceManifest,
  EvidenceManifestV1,
  EvidenceSealReference,
  EvidenceVoucherFact,
} from '@octap/contracts';
import {
  AUDIT_NETWORKS,
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_V2,
  BUNDLE_FORMAT_V3,
  MANIFEST_FORMAT,
  MANIFEST_FORMAT_V2,
  MANIFEST_FORMAT_V3,
  buildManifest,
  manifestHash,
} from '@octap/verify';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import {
  EvidenceRepository,
  type EvidenceFormat,
  type EvidencePeriodRow,
} from '#infra/db/repositories/evidence.repository.js';
import { walrusConsoleNetwork } from '#infra/clients/walrus/walrus-console.client.js';

/** At most this many copies are named in one manifest; any more wait for the next period. */
export const MAX_ARCHIVE_ANCHORS = 200;

/**
 * The format a period was sealed in: v1 periods have no vouchers section, v3 periods name earlier
 * periods' copies (an empty list included).
 */
export function formatOf(
  period: Pick<EvidencePeriodRow, 'voucherHash'> & Partial<Pick<EvidencePeriodRow, 'archiveAnchors'>>,
): EvidenceFormat {
  if (period.voucherHash === null) return 'v1';
  return period.archiveAnchors == null ? 'v2' : 'v3';
}

/** How long one evidence period lasts. A day by default; minutes for a demo. */
export function evidencePeriodMs(): number {
  return Number(process.env.EVIDENCE_PERIOD_MS ?? 86_400_000);
}

/** The start of the period `at` falls in. Periods are aligned to the Unix epoch, so a day is a UTC day. */
export function periodStartOf(at: Date, periodMs = evidencePeriodMs()): Date {
  return new Date(Math.floor(at.getTime() / periodMs) * periodMs);
}

export interface BuiltPeriod {
  manifest: EvidenceManifest;
  manifestHash: string;
  ledger: EvidenceLedgerFact[];
  audit: EvidenceAuditFact[];
  /** Null for a v1 period. */
  vouchers: EvidenceVoucherFact[] | null;
  /** Null for a v1 or v2 period. */
  archives: EvidenceArchiveAnchor[] | null;
}

/**
 * Builds a period's evidence from the database (OCT-77). The one place that turns rows into a
 * manifest: the worker seals what it builds, and a bundle or a check builds the same period again,
 * so any later change to the rows shows up as a different hash.
 */
@Injectable()
export class EvidenceBuilder {
  constructor(private readonly evidence: EvidenceRepository) {}

  /**
   * `archives` makes it a v3 manifest naming those copies; `format` picks v1 or v2 otherwise. The
   * copies are not facts of the period: the worker chooses them when it records the period, and a
   * rebuild takes them as recorded.
   */
  async build(
    db: DrizzleDb,
    organizationId: string,
    start: Date,
    end: Date,
    previousManifestHash: string | null,
    options: { format?: Exclude<EvidenceFormat, 'v3'>; archives?: readonly EvidenceArchiveAnchor[] } = {},
  ): Promise<BuiltPeriod> {
    const archives = options.archives
      ? options.archives.map(({ periodStart, walrusBlobId }) => ({ periodStart, walrusBlobId }))
      : null;
    const withVouchers = archives !== null || (options.format ?? 'v2') === 'v2';
    const ledger = await this.evidence.ledgerFacts(db, organizationId, start, end);
    const audit = await this.evidence.auditFacts(db, organizationId, start, end);
    const vouchers = withVouchers ? await this.evidence.voucherFacts(db, organizationId, start, end, ledger) : null;
    const manifest = buildManifest({
      organizationId,
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
      ledger,
      audit,
      vouchers: vouchers ?? undefined,
      archives: archives ?? undefined,
      previousManifestHash,
    });
    return { manifest, manifestHash: manifestHash(manifest), ledger, audit, vouchers, archives };
  }

  /** A sealed period built again from the database now, in the format it was sealed in. */
  rebuild(db: DrizzleDb, period: EvidencePeriodRow): Promise<BuiltPeriod> {
    const format = formatOf(period);
    return this.build(db, period.organizationId, period.periodStart, period.periodEnd, period.previousManifestHash, {
      format: format === 'v1' ? 'v1' : 'v2',
      archives: format === 'v3' ? (period.archiveAnchors ?? []) : undefined,
    });
  }

  /** A period's manifest as it was sealed, from the hashes recorded with it. */
  sealedManifest(period: EvidencePeriodRow): EvidenceManifest {
    const v1: EvidenceManifestV1 = {
      format: MANIFEST_FORMAT,
      organizationId: period.organizationId,
      periodStart: period.periodStart.toISOString(),
      periodEnd: period.periodEnd.toISOString(),
      ledger: { count: period.ledgerCount, sha256: period.ledgerHash },
      audit: { count: period.auditCount, sha256: period.auditHash },
      previousManifestHash: period.previousManifestHash,
    };
    if (period.voucherHash === null) return v1;
    const v2 = {
      ...v1,
      format: MANIFEST_FORMAT_V2,
      vouchers: { count: period.voucherCount ?? 0, sha256: period.voucherHash },
    } as const;
    if (period.archiveAnchors == null) return v2;
    return { ...v2, format: MANIFEST_FORMAT_V3, archives: period.archiveAnchors };
  }

  /** Where the period's seal is on Sui, null while it is still SEALING. */
  sealReference(period: EvidencePeriodRow): EvidenceSealReference | null {
    if (period.status !== 'SEALED' || !period.sealObjectId || !period.sealedAt) return null;
    return {
      network: period.network,
      packageId: (AUDIT_NETWORKS as Record<string, { packageId: string } | undefined>)[period.network]?.packageId ?? '',
      sealObjectId: period.sealObjectId,
      transactionDigest: period.sealDigest ?? '',
      sealedAt: period.sealedAt.toISOString(),
    };
  }

  /**
   * The file an Owner hands to an auditor: the manifest as sealed, and the period's facts as the
   * database holds them now. If a fact changed after sealing, the verifier says which section.
   */
  async bundle(db: DrizzleDb, period: EvidencePeriodRow): Promise<EvidenceBundle> {
    if (!this.sealReference(period)) throw new Error(`Evidence period ${period.id} is not sealed yet`);
    return this.bundleOf(period, await this.rebuild(db, period));
  }

  /** The organization's evidence history from its sealed periods, oldest first. */
  historyOf(organizationId: string, periods: readonly EvidencePeriodRow[], exportedAt = new Date()): EvidenceHistory {
    return {
      format: 'octap.evidence.history/v1',
      organizationId,
      exportedAt: exportedAt.toISOString(),
      walrusNetwork: periods.some((period) => period.walrusBlobId) ? walrusConsoleNetwork() : null,
      periods: periods.map((period) => ({
        manifest: this.sealedManifest(period),
        manifestHash: period.manifestHash,
        seal: this.sealReference(period)!,
        archive: { status: period.archiveStatus, walrusBlobId: period.walrusBlobId },
      })),
    };
  }

  /** The file of a sealed period from facts already rebuilt (`rebuild`). */
  bundleOf(period: EvidencePeriodRow, built: BuiltPeriod): EvidenceBundle {
    const seal = this.sealReference(period);
    if (!seal) throw new Error(`Evidence period ${period.id} is not sealed yet`);
    const manifest = this.sealedManifest(period);
    const common = { manifestHash: period.manifestHash, seal, ledger: built.ledger, audit: built.audit };
    if (manifest.format === MANIFEST_FORMAT) return { format: BUNDLE_FORMAT, manifest, ...common };
    if (manifest.format === MANIFEST_FORMAT_V2)
      return { format: BUNDLE_FORMAT_V2, manifest, ...common, vouchers: built.vouchers ?? [] };
    return { format: BUNDLE_FORMAT_V3, manifest, ...common, vouchers: built.vouchers ?? [] };
  }
}
