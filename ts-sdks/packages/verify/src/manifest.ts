import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type {
  EvidenceAuditFact,
  EvidenceLedgerFact,
  EvidenceManifest,
  EvidenceManifestV1,
  EvidenceManifestV2,
  EvidenceSection,
  EvidenceVoucherFact,
} from '@octap/contracts';

/** v1: ledger and audit. Periods sealed before vouchers were sealed keep it. */
export const MANIFEST_FORMAT = 'octap.evidence.manifest/v1' as const;
export const BUNDLE_FORMAT = 'octap.evidence/v1' as const;
/** v2: v1 with a vouchers section. */
export const MANIFEST_FORMAT_V2 = 'octap.evidence.manifest/v2' as const;
export const BUNDLE_FORMAT_V2 = 'octap.evidence/v2' as const;

/** A section a manifest seals. */
export type EvidenceSectionName = 'ledger' | 'audit' | 'vouchers';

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
  /** Given for a v2 manifest; left out for v1. */
  vouchers?: readonly EvidenceVoucherFact[];
  previousManifestHash: string | null;
}

/**
 * The manifest of one period: v2 when `vouchers` is given, v1 otherwise. Facts must already be in
 * their canonical order (see Core's builder).
 */
export function buildManifest(input: ManifestInput & { vouchers: readonly EvidenceVoucherFact[] }): EvidenceManifestV2;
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
  if (!input.vouchers) return v1;
  return { ...v1, format: MANIFEST_FORMAT_V2, vouchers: sectionOf(input.vouchers) } satisfies EvidenceManifestV2;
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
  if (a.format === MANIFEST_FORMAT_V2 && b.format === MANIFEST_FORMAT_V2 && differs(a.vouchers, b.vouchers))
    out.push('vouchers');
  return out;
}
