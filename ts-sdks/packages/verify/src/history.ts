import type { EvidenceHistory, EvidenceManifest } from '@octap/contracts';
import { MANIFEST_FORMAT_V3, manifestHash } from './manifest.js';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import type { SealReader } from './seal.js';

export const HISTORY_FORMAT = 'octap.evidence.history/v1' as const;

/** Whether a Walrus blob exists: true, false, or null when it could not be told. */
export interface BlobChecker {
  exists(blobId: string): Promise<boolean | null>;
}

/** Public Walrus aggregators, per network. Any aggregator serves any blob: none is OctaP's. */
export const WALRUS_AGGREGATORS: Record<string, string> = {
  mainnet: 'https://aggregator.walrus-mainnet.walrus.space',
  testnet: 'https://aggregator.walrus-testnet.walrus.space',
};

/** Asks a Walrus aggregator whether it can serve a blob, without downloading it. */
export function aggregatorBlobChecker(aggregatorUrl: string, fetchImpl: typeof fetch = fetch): BlobChecker {
  const base = aggregatorUrl.replace(/\/+$/, '');
  return {
    async exists(blobId) {
      try {
        const res = await fetchImpl(`${base}/v1/blobs/${encodeURIComponent(blobId)}`, { method: 'HEAD' });
        if (res.ok) return true;
        if (res.status === 404) return false;
        return null;
      } catch {
        return null;
      }
    },
  };
}

export interface HistoryVerification {
  result: 'MATCH' | 'MISMATCH';
  /** Sealed periods checked. */
  periods: number;
  /** Copies whose id a later seal names. */
  copiesSealed: number;
  /** Copies no seal names yet: kept after the last seal. Not a mismatch, but not proven either. */
  copiesNotYetSealed: number;
  /** Copies Walrus served, when checked; null when not checked. */
  copiesFound: number | null;
  /** One plain sentence per problem; empty on MATCH. */
  problems: string[];
  /** Things that could not be proven either way. */
  warnings: string[];
}

const CONCURRENCY = 8;

/**
 * Checks an organization's whole evidence history, trusting nothing in the file:
 * - each period's manifest hashes to its seal, read straight from Sui, and names the same
 *   organization, period and previous period;
 * - the periods form one unbroken chain from the organization's first seal;
 * - each copy id the file gives is the one a later seal names, and every copy a seal names is in
 *   the file;
 * - with `blobs`, each named copy is still on Walrus.
 * Opening a copy needs its decryption key; that a copy exists and is the sealed one does not.
 */
export async function verifyHistory(
  history: EvidenceHistory,
  reader: SealReader,
  options: { blobs?: BlobChecker } = {},
): Promise<HistoryVerification> {
  if (history?.format !== HISTORY_FORMAT || !Array.isArray(history.periods))
    throw new Error(`Not an Octap evidence history (expected format "${HISTORY_FORMAT}")`);
  if (!reader.latestSealId) throw new Error("verifyHistory needs a reader that reads the organization's latest seal");
  const problems: string[] = [];
  const warnings: string[] = [];
  const periods = history.periods;
  const dayOf = (manifest: EvidenceManifest) => manifest.periodStart;

  // The chain, as the file gives it.
  periods.forEach(({ manifest, manifestHash: stated }, i) => {
    if (manifest.organizationId !== history.organizationId)
      problems.push(`The period ${dayOf(manifest)} belongs to another organization`);
    if (manifestHash(manifest) !== stated)
      problems.push(`The period ${dayOf(manifest)} does not hash to the hash the file gives for it`);
    if (i === 0) {
      if (manifest.previousManifestHash !== null)
        problems.push(`The history does not start at the organization's first sealed period`);
      return;
    }
    const before = periods[i - 1].manifest;
    if (Date.parse(manifest.periodStart) !== Date.parse(before.periodEnd))
      problems.push(`A period is missing between ${dayOf(before)} and ${dayOf(manifest)}`);
    if (manifest.previousManifestHash !== manifestHash(before))
      problems.push(`The period ${dayOf(manifest)} does not follow ${dayOf(before)} in the chain`);
  });

  // The file must reach the organization's latest seal: a history cut short could leave out the
  // very seal that names a swapped copy, which would then pass as a copy not named yet.
  const latest = await reader.latestSealId(history.organizationId);
  const last = periods.at(-1)?.seal.sealObjectId;
  if (!last) {
    if (latest) problems.push('The history is empty, but the organization has sealed periods');
  } else if (!latest || normalizeSuiAddress(latest) !== normalizeSuiAddress(last))
    problems.push("The history stops before the organization's latest seal: download it again");

  // Each period against its seal on Sui.
  await eachLimited(periods, CONCURRENCY, async ({ manifest, seal: reference }) => {
    const seal = await reader.readSeal(reference.sealObjectId);
    if (!seal) {
      problems.push(`There is no Octap evidence seal for the period ${dayOf(manifest)}`);
      return;
    }
    if (
      seal.manifestHash !== manifestHash(manifest) ||
      seal.organizationId !== manifest.organizationId ||
      seal.periodStartMs !== Date.parse(manifest.periodStart) ||
      seal.periodEndMs !== Date.parse(manifest.periodEnd) ||
      seal.previousManifestHash !== (manifest.previousManifestHash ?? null)
    )
      problems.push(`The period ${dayOf(manifest)} is not the one sealed`);
  });

  // Copies: what the later seals name against what the file says.
  const named = new Map<string, string>();
  for (const { manifest } of periods) {
    if (manifest.format !== MANIFEST_FORMAT_V3) continue;
    for (const anchor of manifest.archives) {
      const key = new Date(anchor.periodStart).toISOString();
      if (!(Date.parse(anchor.periodStart) < Date.parse(manifest.periodStart)))
        problems.push(`The period ${dayOf(manifest)} names a copy of a period that is not before it`);
      if (named.has(key)) problems.push(`Two seals name a copy of the period ${anchor.periodStart}`);
      named.set(key, anchor.walrusBlobId);
    }
  }
  let copiesSealed = 0;
  let copiesNotYetSealed = 0;
  const listed = new Set<string>();
  for (const { manifest, archive } of periods) {
    const key = new Date(manifest.periodStart).toISOString();
    listed.add(key);
    const sealedId = named.get(key);
    const givenId = archive?.walrusBlobId ?? null;
    if (sealedId === undefined) {
      if (givenId) copiesNotYetSealed++;
      continue;
    }
    if (givenId === sealedId) copiesSealed++;
    else if (givenId === null)
      problems.push(`The copy of the period ${dayOf(manifest)} is sealed but missing from the file`);
    else problems.push(`The copy of the period ${dayOf(manifest)} is not the one sealed`);
  }
  for (const key of named.keys())
    if (!listed.has(key)) problems.push(`A seal names a copy of the period ${key}, which the file leaves out`);
  if (copiesNotYetSealed)
    warnings.push(
      `${copiesNotYetSealed} ${copiesNotYetSealed === 1 ? 'copy is' : 'copies are'} not named by a seal yet: kept after the last one`,
    );

  // The named copies on Walrus.
  let copiesFound: number | null = null;
  if (options.blobs) {
    copiesFound = 0;
    let unknown = 0;
    await eachLimited([...named.entries()], CONCURRENCY, async ([day, blobId]) => {
      const exists = await options.blobs!.exists(blobId);
      if (exists === true) copiesFound!++;
      else if (exists === false) problems.push(`The sealed copy of the period ${day} is not on Walrus`);
      else unknown++;
    });
    if (unknown) warnings.push(`Walrus could not be asked about ${unknown} ${unknown === 1 ? 'copy' : 'copies'}`);
  }

  return {
    result: problems.length ? 'MISMATCH' : 'MATCH',
    periods: periods.length,
    copiesSealed,
    copiesNotYetSealed,
    copiesFound,
    problems,
    warnings,
  };
}

async function eachLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await run(items[next++]);
  });
  await Promise.all(workers);
}
