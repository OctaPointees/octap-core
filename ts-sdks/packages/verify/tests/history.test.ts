import { describe, expect, it, vi } from 'vitest';
import type { EvidenceArchiveAnchor, EvidenceHistory, EvidenceHistoryPeriod } from '@octap/contracts';
import {
  HISTORY_FORMAT,
  aggregatorBlobChecker,
  buildManifest,
  manifestHash,
  verifyHistory,
  type BlobChecker,
  type OnChainSeal,
  type SealReader,
} from '../src/index.js';

const ORG = '0b6c2f1e-1111-4222-8333-444455556666';
const DAY = 86_400_000;
const dayIso = (n: number) => new Date(Date.UTC(2026, 10, n)).toISOString();
const blobOf = (n: number) => `blob-of-day-${n}`;

/**
 * Days `first`..`last`, sealed in a chain the way Core seals them: each day's manifest names the
 * copy of the day before (from v3 on), and every day has a copy.
 */
function chain(first: number, last: number) {
  const periods: EvidenceHistoryPeriod[] = [];
  const seals = new Map<string, OnChainSeal>();
  let previous: string | null = null;
  for (let n = first; n <= last; n++) {
    const archives: EvidenceArchiveAnchor[] =
      n > first ? [{ periodStart: dayIso(n - 1), walrusBlobId: blobOf(n - 1) }] : [];
    const manifest = buildManifest({
      organizationId: ORG,
      periodStart: dayIso(n),
      periodEnd: dayIso(n + 1),
      ledger: [],
      audit: [],
      vouchers: [],
      archives,
      previousManifestHash: previous,
    });
    const hash = manifestHash(manifest);
    const sealObjectId = `0xseal-${n}`;
    seals.set(sealObjectId, {
      sealObjectId,
      organizationId: ORG,
      periodStartMs: Date.parse(dayIso(n)),
      periodEndMs: Date.parse(dayIso(n)) + DAY,
      manifestHash: hash,
      previousManifestHash: previous,
      sealedAtMs: Date.parse(dayIso(n)) + DAY + 600_000,
      transactionDigest: `Tx-${n}`,
    });
    periods.push({
      manifest,
      manifestHash: hash,
      seal: { network: 'testnet', packageId: '0x1', sealObjectId, transactionDigest: `Tx-${n}`, sealedAt: '' },
      archive: { status: 'ARCHIVED', walrusBlobId: blobOf(n) },
    });
    previous = hash;
  }
  const history: EvidenceHistory = {
    format: HISTORY_FORMAT,
    organizationId: ORG,
    exportedAt: '',
    walrusNetwork: 'mainnet',
    periods,
  };
  const reader: SealReader = {
    readSeal: async (id) => seals.get(id) ?? null,
    latestSealId: async () => (last >= first ? `0xseal-${last}` : null),
  };
  return { history, reader, seals };
}

const walrusWith = (present: string[], unknown: string[] = []): BlobChecker => ({
  exists: async (id) => (unknown.includes(id) ? null : present.includes(id)),
});

describe('verifyHistory', () => {
  it('matches an untouched history, and counts the copies under seal', async () => {
    const { history, reader } = chain(20, 23);
    const result = await verifyHistory(history, reader, {
      blobs: walrusWith([20, 21, 22, 23].map(blobOf)),
    });
    expect(result).toEqual({
      result: 'MATCH',
      periods: 4,
      copiesSealed: 3,
      copiesNotYetSealed: 1,
      copiesFound: 3,
      problems: [],
      warnings: ['1 copy is not named by a seal yet: kept after the last one'],
    });
  });

  it('catches a copy swapped for another file, or dropped from the file', async () => {
    const { history, reader } = chain(20, 23);
    const swapped = structuredClone(history);
    swapped.periods[1].archive.walrusBlobId = 'another-file';
    expect((await verifyHistory(swapped, reader)).problems).toEqual([
      `The copy of the period ${dayIso(21)} is not the one sealed`,
    ]);
    const dropped = structuredClone(history);
    dropped.periods[1].archive = { status: 'PENDING', walrusBlobId: null };
    expect((await verifyHistory(dropped, reader)).problems).toEqual([
      `The copy of the period ${dayIso(21)} is sealed but missing from the file`,
    ]);
  });

  it('catches a sealed copy that is gone from Walrus, and says when Walrus could not answer', async () => {
    const { history, reader } = chain(20, 22);
    const result = await verifyHistory(history, reader, { blobs: walrusWith([blobOf(20)], [blobOf(21)]) });
    expect(result.result).toBe('MATCH');
    expect(result.warnings).toContain('Walrus could not be asked about 1 copy');
    const gone = await verifyHistory(history, reader, { blobs: walrusWith([]) });
    expect(gone.result).toBe('MISMATCH');
    expect(gone.problems).toEqual(
      expect.arrayContaining([`The sealed copy of the period ${dayIso(20)} is not on Walrus`]),
    );
  });

  it('catches a period left out, a history cut short at the start, and a period not as sealed', async () => {
    const { history, reader, seals } = chain(20, 23);
    const gap = structuredClone(history);
    gap.periods.splice(2, 1);
    const gapResult = await verifyHistory(gap, reader);
    expect(gapResult.problems).toContain(`A period is missing between ${dayIso(21)} and ${dayIso(23)}`);
    // Day 22's copy is named by day 23's seal, and the file no longer has day 22.
    expect(gapResult.problems).toContain(`A seal names a copy of the period ${dayIso(22)}, which the file leaves out`);

    const cut = structuredClone(history);
    cut.periods.shift();
    expect((await verifyHistory(cut, reader)).problems).toContain(
      "The history does not start at the organization's first sealed period",
    );

    const edited = structuredClone(history);
    edited.periods[3].manifest.ledger = { count: 1, sha256: 'f'.repeat(64) };
    edited.periods[3].manifestHash = manifestHash(edited.periods[3].manifest);
    expect((await verifyHistory(edited, reader)).problems).toEqual([`The period ${dayIso(23)} is not the one sealed`]);

    seals.delete('0xseal-20');
    expect((await verifyHistory(history, reader)).problems).toContain(
      `There is no Octap evidence seal for the period ${dayIso(20)}`,
    );
  });

  it('catches another organization and a hash the file states wrongly', async () => {
    const { history, reader } = chain(20, 21);
    const other = structuredClone(history);
    other.organizationId = '99999999-1111-4222-8333-444455556666';
    expect((await verifyHistory(other, reader)).problems).toContain(
      `The period ${dayIso(20)} belongs to another organization`,
    );
    const stated = structuredClone(history);
    stated.periods[0].manifestHash = 'e'.repeat(64);
    expect((await verifyHistory(stated, reader)).problems).toContain(
      `The period ${dayIso(20)} does not hash to the hash the file gives for it`,
    );
  });

  it('refuses a file that is not a history', async () => {
    const { reader } = chain(20, 20);
    await expect(verifyHistory({ format: 'x' } as never, reader)).rejects.toThrow(/Not an Octap evidence history/);
  });
});

describe('verifyHistory: the end of the history', () => {
  it('refuses a history cut before the seal that would name a swapped copy', async () => {
    const { history, reader } = chain(20, 23);
    // Day 22's copy is swapped, and the file stops before day 23, whose seal names the real one.
    const cut = structuredClone(history);
    cut.periods.pop();
    cut.periods[2].archive.walrusBlobId = 'another-file';
    const result = await verifyHistory(cut, reader);
    expect(result.result).toBe('MISMATCH');
    expect(result.problems).toEqual(["The history stops before the organization's latest seal: download it again"]);
  });

  it('refuses an empty history of an organization that has seals, and accepts one that has none', async () => {
    const { history, reader } = chain(20, 21);
    const empty = { ...history, periods: [] };
    expect((await verifyHistory(empty, reader)).problems).toEqual([
      'The history is empty, but the organization has sealed periods',
    ]);
    const none: SealReader = { readSeal: async () => null, latestSealId: async () => null };
    expect(await verifyHistory(empty, none)).toMatchObject({ result: 'MATCH', periods: 0 });
  });

  it('needs a reader that reads the latest seal', async () => {
    const { history, reader } = chain(20, 20);
    await expect(verifyHistory(history, { readSeal: reader.readSeal })).rejects.toThrow(/latest seal/);
  });

  it('refuses a manifest that names a copy of a period not before it', async () => {
    const { history } = chain(20, 21);
    const forward = structuredClone(history);
    const manifest = forward.periods[1].manifest;
    if (manifest.format !== 'octap.evidence.manifest/v3') throw new Error('expected v3');
    manifest.archives = [{ periodStart: dayIso(21), walrusBlobId: blobOf(21) }];
    const result = await verifyHistory(forward, {
      readSeal: async () => null,
      latestSealId: async () => '0xseal-21',
    });
    expect(result.problems).toContain(`The period ${dayIso(21)} names a copy of a period that is not before it`);
  });
});

describe('aggregatorBlobChecker', () => {
  it('asks the aggregator with HEAD: found, not found, or unknown', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/here')) return new Response(null, { status: 200 });
      if (url.endsWith('/gone')) return new Response(null, { status: 404 });
      if (url.endsWith('/down')) return new Response(null, { status: 503 });
      throw new Error('offline');
    });
    const checker = aggregatorBlobChecker('https://agg.example/', fetchImpl as unknown as typeof fetch);
    await expect(checker.exists('here')).resolves.toBe(true);
    await expect(checker.exists('gone')).resolves.toBe(false);
    await expect(checker.exists('down')).resolves.toBeNull();
    await expect(checker.exists('nowhere')).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledWith('https://agg.example/v1/blobs/here', { method: 'HEAD' });
  });
});
