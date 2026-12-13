import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type {
  EvidenceArchiveAnchor,
  EvidenceAuditFact,
  EvidenceLedgerFact,
  EvidenceManifest,
  EvidenceManifestV1,
  EvidenceManifestV2,
  EvidenceManifestV3,
  EvidenceSection,
  EvidenceVoucherFact,
} from '@octap/contracts';

/** v1: ledger and audit. Periods sealed before vouchers were sealed keep it. */
export const MANIFEST_FORMAT = 'octap.evidence.manifest/v1' as const;
export const BUNDLE_FORMAT = 'octap.evidence/v1' as const;
/** v2: v1 with a vouchers section. */
export const MANIFEST_FORMAT_V2 = 'octap.evidence.manifest/v2' as const;
export const BUNDLE_FORMAT_V2 = 'octap.evidence/v2' as const;
/** v3: v2 that also names the Walrus copies of earlier periods. */
export const MANIFEST_FORMAT_V3 = 'octap.evidence.manifest/v3' as const;
export const BUNDLE_FORMAT_V3 = 'octap.evidence/v3' as const;

/** A part of a manifest that can differ between two manifests of the same period. */
export type EvidenceSectionName = 'ledger' | 'audit' | 'vouchers' | 'archives';

/**
 * Canonical JSON: object keys sorted, no whitespace, `undefined` fields left out. Numbers and
 * strings serialize as `JSON.stringify` does, which is what RFC 8785 (JCS) specifies for them.
 * The same value always gives the same text, on any machine.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('canonicalJson: non-finite number');
    if (value === undefined || typeof value === 'function' || typeof value === 'bigint')
      throw new Error(`canonicalJson: unsupported ${typeof value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.keys(value)
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

export function sha256Hex(text: string): string {
  return bytesToHex(sha256(utf8ToBytes(text)));
}

/** A section's hash: sha256 of its facts, one canonical JSON line each, every line ending in `\n`. */
export function sectionOf(
  facts: readonly (EvidenceLedgerFact | EvidenceAuditFact | EvidenceVoucherFact)[],
): EvidenceSection {
  return { count: facts.length, sha256: sha256Hex(facts.map((fact) => `${canonicalJson(fact)}\n`).join('')) };
}

export interface ManifestInput {
  organizationId: string;
  periodStart: string;
  periodEnd: string;
  ledger: readonly EvidenceLedgerFact[];
  audit: readonly EvidenceAuditFact[];
  /** Given for a v2 or v3 manifest; left out for v1. */
  vouchers?: readonly EvidenceVoucherFact[];
  /** Given, with `vouchers`, for a v3 manifest: the earlier periods' copies it names, oldest first. */
  archives?: readonly EvidenceArchiveAnchor[];
  previousManifestHash: string | null;
}

/**
 * The manifest of one period: v3 when `archives` is given (with `vouchers`), v2 when only
 * `vouchers` is, v1 otherwise. Facts must already be in their canonical order (see Core's builder).
 */
export function buildManifest(
  input: ManifestInput & { vouchers: readonly EvidenceVoucherFact[]; archives: readonly EvidenceArchiveAnchor[] },
): EvidenceManifestV3;
export function buildManifest(
  input: ManifestInput & { vouchers: readonly EvidenceVoucherFact[]; archives?: undefined },
): EvidenceManifestV2;
export function buildManifest(input: ManifestInput & { vouchers?: undefined }): EvidenceManifestV1;
export function buildManifest(input: ManifestInput): EvidenceManifest;
export function buildManifest(input: ManifestInput): EvidenceManifest {
  const v1: EvidenceManifestV1 = {
    format: MANIFEST_FORMAT,
    organizationId: input.organizationId,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    ledger: sectionOf(input.ledger),
    audit: sectionOf(input.audit),
    previousManifestHash: input.previousManifestHash,
  };
  if (!input.vouchers) {
    if (input.archives) throw new Error('buildManifest: archives need vouchers (manifest v3)');
    return v1;
  }
  const v2 = { ...v1, format: MANIFEST_FORMAT_V2, vouchers: sectionOf(input.vouchers) } satisfies EvidenceManifestV2;
  if (!input.archives) return v2;
  return {
    ...v2,
    format: MANIFEST_FORMAT_V3,
    archives: input.archives.map(({ periodStart, walrusBlobId }) => ({ periodStart, walrusBlobId })),
  } satisfies EvidenceManifestV3;
}

/** The value sealed on-chain. */
export function manifestHash(manifest: EvidenceManifest): string {
  return sha256Hex(canonicalJson(manifest));
}

/**
 * Which sections of two manifests of the same period differ. Manifests of different formats have
 * no sections in common to compare: none is named, and the manifests themselves differ.
 */
export function differingSections(a: EvidenceManifest, b: EvidenceManifest): EvidenceSectionName[] {
  if (a.format !== b.format) return [];
  const differs = (x: EvidenceSection, y: EvidenceSection) => x.sha256 !== y.sha256 || x.count !== y.count;
  const out: EvidenceSectionName[] = [];
  if (differs(a.ledger, b.ledger)) out.push('ledger');
  if (differs(a.audit, b.audit)) out.push('audit');
  if (a.format !== MANIFEST_FORMAT && b.format !== MANIFEST_FORMAT && differs(a.vouchers, b.vouchers))
    out.push('vouchers');
  if (
    a.format === MANIFEST_FORMAT_V3 &&
    b.format === MANIFEST_FORMAT_V3 &&
    canonicalJson(a.archives) !== canonicalJson(b.archives)
  )
    out.push('archives');
  return out;
}
