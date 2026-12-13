import { describe, expect, it } from 'vitest';
import type {
  EvidenceBundle,
  EvidenceBundleV2,
  EvidenceBundleV3,
  EvidenceLedgerFact,
  EvidenceRecomputation,
  EvidenceVoucherFact,
} from '@octap/contracts';
import {
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_V2,
  BUNDLE_FORMAT_V3,
  MANIFEST_FORMAT,
  MANIFEST_FORMAT_V2,
  MANIFEST_FORMAT_V3,
  buildManifest,
  canonicalJson,
  encodeSealForTesting,
  manifestHash,
  parseSeal,
  sectionOf,
  sha256Hex,
  verifyBundle,
  verifyRecomputation,
  type OnChainSeal,
  type SealReader,
} from '../src/index.js';

const ORG = '0b6c2f1e-1111-4222-8333-444455556666';
const SEAL_ID = '0x' + 'ab'.repeat(32);
const START = '2026-11-25T00:00:00.000Z';
const END = '2026-11-26T00:00:00.000Z';

const earn: EvidenceLedgerFact = {
  id: '11111111-1111-4111-8111-111111111111',
  type: 'EARN',
  pointsAmount: 100,
  purchaseAmount: 10_000,
  memberId: '22222222-2222-4222-8222-222222222222',
  receiptReference: 'R-1',
  reversesTransactionId: null,
  digest: 'Dg1',
  confirmedAt: '2026-11-25T08:00:00.000Z',
};

function bundleAndSeal(previous: string | null = null): { bundle: EvidenceBundle; seal: OnChainSeal } {
  const manifest = buildManifest({
    organizationId: ORG,
    periodStart: START,
    periodEnd: END,
    ledger: [earn],
    audit: [],
    previousManifestHash: previous,
  });
  const hash = manifestHash(manifest);
  const seal: OnChainSeal = {
    sealObjectId: SEAL_ID,
    organizationId: ORG,
    periodStartMs: Date.parse(START),
    periodEndMs: Date.parse(END),
    manifestHash: hash,
    previousManifestHash: previous,
    sealedAtMs: Date.parse(END) + 600_000,
    transactionDigest: 'SealTx',
  };
  const bundle: EvidenceBundle = {
    format: BUNDLE_FORMAT,
    manifest,
    manifestHash: hash,
    seal: { network: 'testnet', packageId: '0x1', sealObjectId: SEAL_ID, transactionDigest: 'SealTx', sealedAt: '' },
    ledger: [earn],
    audit: [],
  };
  return { bundle, seal };
}

const readerOf = (seal: OnChainSeal | null): SealReader => ({ readSeal: async () => seal });

describe('canonicalJson', () => {
  it('sorts keys at every depth and leaves out undefined fields', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: null }], c: 'x' }, u: undefined })).toBe(
      '{"a":{"c":"x","d":[1,{"y":null,"z":1}]},"b":1}',
    );
  });

  it('refuses values JSON cannot carry exactly', () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(/non-finite/);
    expect(() => canonicalJson(1n)).toThrow(/bigint/);
  });

  it('gives a section hash over one line per fact, and the empty hash for no facts', () => {
    expect(sectionOf([])).toEqual({ count: 0, sha256: sha256Hex('') });
    expect(sectionOf([earn]).sha256).toBe(sha256Hex(`${canonicalJson(earn)}\n`));
  });
});

describe('verifyBundle', () => {
  it('matches an untouched bundle', async () => {
    const { bundle, seal } = bundleAndSeal();
    await expect(verifyBundle(bundle, readerOf(seal))).resolves.toMatchObject({ result: 'MATCH', mismatched: [] });
  });

  it('names the ledger when a fact was edited after sealing', async () => {
    const { bundle, seal } = bundleAndSeal();
    bundle.ledger = [{ ...earn, pointsAmount: 1000 }];
    await expect(verifyBundle(bundle, readerOf(seal))).resolves.toMatchObject({
      result: 'MISMATCH',
      mismatched: ['ledger'],
    });
  });

  it('refuses a manifest rewritten to fit edited facts', async () => {
    const { bundle, seal } = bundleAndSeal();
    bundle.ledger = [];
    bundle.manifest = { ...bundle.manifest, ledger: sectionOf([]) };
    await expect(verifyBundle(bundle, readerOf(seal))).resolves.toMatchObject({
      result: 'MISMATCH',
      mismatched: ['manifest'],
    });
  });

  it('refuses a seal of another organization or period', async () => {
    const { bundle, seal } = bundleAndSeal();
    await expect(verifyBundle(bundle, readerOf({ ...seal, organizationId: 'other' }))).resolves.toMatchObject({
      result: 'MISMATCH',
      mismatched: ['manifest'],
      reasons: ['The seal belongs to another organization'],
    });
    await expect(verifyBundle(bundle, readerOf({ ...seal, periodEndMs: seal.periodEndMs + 1 }))).resolves.toMatchObject(
      { mismatched: ['manifest'] },
    );
  });

  it('refuses a seal that is not a genuine one', async () => {
    const { bundle } = bundleAndSeal();
    await expect(verifyBundle(bundle, readerOf(null))).resolves.toMatchObject({
      result: 'MISMATCH',
      mismatched: ['seal'],
    });
  });

  it('refuses a file that is not a bundle', async () => {
    await expect(verifyBundle({} as EvidenceBundle, readerOf(null))).rejects.toThrow(/Not an Octap evidence bundle/);
  });
});

describe('verifyRecomputation', () => {
  function recomputation(): { recomputation: EvidenceRecomputation; seal: OnChainSeal } {
    const { bundle, seal } = bundleAndSeal('c'.repeat(64));
    return {
      seal,
      recomputation: {
        periodId: 'p',
        sealedManifest: bundle.manifest,
        recomputedManifest: bundle.manifest,
        seal: bundle.seal,
        computedAt: '',
      },
    };
  }

  it('matches when the database still holds what was sealed', async () => {
    const { recomputation: r, seal } = recomputation();
    await expect(verifyRecomputation(r, readerOf(seal))).resolves.toMatchObject({ result: 'MATCH' });
  });

  it('names the section that changed since sealing', async () => {
    const { recomputation: r, seal } = recomputation();
    r.recomputedManifest = { ...r.recomputedManifest, audit: { count: 1, sha256: 'f'.repeat(64) } };
    await expect(verifyRecomputation(r, readerOf(seal))).resolves.toMatchObject({
      result: 'MISMATCH',
      mismatched: ['audit'],
    });
  });

  it("refuses OctaP's own record of the seal when it disagrees with the chain", async () => {
    const { recomputation: r, seal } = recomputation();
    r.sealedManifest = { ...r.sealedManifest, ledger: { count: 0, sha256: sha256Hex('') } };
    r.recomputedManifest = r.sealedManifest;
    await expect(verifyRecomputation(r, readerOf(seal))).resolves.toMatchObject({ mismatched: ['manifest'] });
  });

  it('cannot check a period that is not sealed yet', async () => {
    const { recomputation: r, seal } = recomputation();
    await expect(verifyRecomputation({ ...r, seal: null }, readerOf(seal))).rejects.toThrow(/not sealed yet/);
  });
});

describe('format v2: voucher facts', () => {
  const grant: EvidenceVoucherFact = {
    kind: 'GRANT',
    voucherCopyId: '33333333-3333-4333-8333-333333333333',
    voucherId: '44444444-4444-4444-8444-444444444444',
    memberId: earn.memberId,
    transactionId: null,
    digest: 'Dg2',
    confirmedAt: '2026-11-25T09:00:00.000Z',
  };

  function v2(): { bundle: EvidenceBundleV2; seal: OnChainSeal } {
    const manifest = buildManifest({
      organizationId: ORG,
      periodStart: START,
      periodEnd: END,
      ledger: [earn],
      audit: [],
      vouchers: [grant],
      previousManifestHash: null,
    });
    const hash = manifestHash(manifest);
    return {
      seal: {
        sealObjectId: SEAL_ID,
        organizationId: ORG,
        periodStartMs: Date.parse(START),
        periodEndMs: Date.parse(END),
        manifestHash: hash,
        previousManifestHash: null,
        sealedAtMs: Date.parse(END) + 600_000,
        transactionDigest: 'SealTx',
      },
      bundle: {
        format: BUNDLE_FORMAT_V2,
        manifest,
        manifestHash: hash,
        seal: {
          network: 'testnet',
          packageId: '0x1',
          sealObjectId: SEAL_ID,
          transactionDigest: 'SealTx',
          sealedAt: '',
        },
        ledger: [earn],
        audit: [],
        vouchers: [grant],
      },
    };
  }

  it('builds v2 when given voucher facts, even none, and v1 without', () => {
    const base = {
      organizationId: ORG,
      periodStart: START,
      periodEnd: END,
      ledger: [],
      audit: [],
      previousManifestHash: null,
    };
    expect(buildManifest(base).format).toBe(MANIFEST_FORMAT);
    expect(buildManifest({ ...base, vouchers: [] })).toMatchObject({
      format: MANIFEST_FORMAT_V2,
      vouchers: { count: 0, sha256: sha256Hex('') },
    });
    // The same facts hash differently as v1 and v2: a period can't pass for the other format.
    expect(manifestHash(buildManifest(base))).not.toBe(manifestHash(buildManifest({ ...base, vouchers: [] })));
  });

  it('matches an untouched v2 bundle, and still matches a v1 one', async () => {
    const { bundle, seal } = v2();
    await expect(verifyBundle(bundle, readerOf(seal))).resolves.toMatchObject({ result: 'MATCH' });
    const old = bundleAndSeal();
    await expect(verifyBundle(old.bundle, readerOf(old.seal))).resolves.toMatchObject({ result: 'MATCH' });
  });

  it('names the vouchers when a voucher fact was edited or left out after sealing', async () => {
    const { bundle, seal } = v2();
    const edited = { ...bundle, vouchers: [{ ...grant, memberId: 'someone-else' }] };
    await expect(verifyBundle(edited, readerOf(seal))).resolves.toMatchObject({
      result: 'MISMATCH',
      mismatched: ['vouchers'],
      reasons: ['The voucher facts in this file are not the ones sealed'],
    });
    await expect(verifyBundle({ ...bundle, vouchers: [] }, readerOf(seal))).resolves.toMatchObject({
      mismatched: ['vouchers'],
    });
  });

  it('refuses a v2 bundle passed off as v1 without its voucher facts', async () => {
    const { bundle, seal } = v2();
    const manifestV1: Record<string, unknown> = { ...bundle.manifest, format: MANIFEST_FORMAT };
    delete manifestV1.vouchers;
    const relabelled = {
      format: BUNDLE_FORMAT,
      manifest: manifestV1,
      manifestHash: bundle.manifestHash,
      seal: bundle.seal,
      ledger: bundle.ledger,
      audit: bundle.audit,
    } as unknown as EvidenceBundle;
    await expect(verifyBundle(relabelled, readerOf(seal))).resolves.toMatchObject({
      result: 'MISMATCH',
      mismatched: ['manifest'],
    });
  });

  it('refuses a bundle whose format and manifest format disagree, or a v2 one without voucher facts', async () => {
    const { bundle, seal } = v2();
    await expect(verifyBundle({ ...bundle, format: BUNDLE_FORMAT } as never, readerOf(seal))).rejects.toThrow(
      /Not an Octap evidence bundle/,
    );
    const noVouchers: Partial<EvidenceBundleV2> = { ...bundle };
    delete noVouchers.vouchers;
    await expect(verifyBundle(noVouchers as never, readerOf(seal))).rejects.toThrow(/Not an Octap evidence bundle/);
  });

  it("names the vouchers when the database's voucher facts changed since sealing", async () => {
    const { bundle, seal } = v2();
    const r: EvidenceRecomputation = {
      periodId: 'p',
      sealedManifest: bundle.manifest,
      recomputedManifest: { ...bundle.manifest, vouchers: { count: 2, sha256: 'f'.repeat(64) } },
      seal: bundle.seal,
      computedAt: '',
    };
    await expect(verifyRecomputation(r, readerOf(seal))).resolves.toMatchObject({
      result: 'MISMATCH',
      mismatched: ['vouchers'],
      reasons: ['The voucher data has changed since it was sealed'],
    });
    await expect(
      verifyRecomputation({ ...r, recomputedManifest: bundle.manifest }, readerOf(seal)),
    ).resolves.toMatchObject({ result: 'MATCH' });
  });
});

describe("format v3: earlier periods' Walrus copies", () => {
  const archives = [
    { periodStart: '2026-11-23T00:00:00.000Z', walrusBlobId: 'blob-23' },
    { periodStart: '2026-11-24T00:00:00.000Z', walrusBlobId: 'blob-24' },
  ];

  function v3(): { bundle: EvidenceBundleV3; seal: OnChainSeal } {
    const manifest = buildManifest({
      organizationId: ORG,
      periodStart: START,
      periodEnd: END,
      ledger: [earn],
      audit: [],
      vouchers: [],
      archives,
      previousManifestHash: null,
    });
    const hash = manifestHash(manifest);
    return {
      seal: {
        sealObjectId: SEAL_ID,
        organizationId: ORG,
        periodStartMs: Date.parse(START),
        periodEndMs: Date.parse(END),
        manifestHash: hash,
        previousManifestHash: null,
        sealedAtMs: Date.parse(END) + 600_000,
        transactionDigest: 'SealTx',
      },
      bundle: {
        format: BUNDLE_FORMAT_V3,
        manifest,
        manifestHash: hash,
        seal: {
          network: 'testnet',
          packageId: '0x1',
          sealObjectId: SEAL_ID,
          transactionDigest: 'SealTx',
          sealedAt: '',
        },
        ledger: [earn],
        audit: [],
        vouchers: [],
      },
    };
  }

  it('builds v3 when given copies, even none, and keeps only their two fields', () => {
    const base = {
      organizationId: ORG,
      periodStart: START,
      periodEnd: END,
      ledger: [],
      audit: [],
      previousManifestHash: null,
    };
    expect(buildManifest({ ...base, vouchers: [], archives: [] })).toMatchObject({
      format: MANIFEST_FORMAT_V3,
      archives: [],
    });
    const extra = [{ ...archives[0], note: 'x' }] as unknown as typeof archives;
    expect(buildManifest({ ...base, vouchers: [], archives: extra }).archives).toEqual([archives[0]]);
    expect(buildManifest({ ...base, vouchers: [] }).format).toBe(MANIFEST_FORMAT_V2);
    expect(() => buildManifest({ ...base, archives: [] } as never)).toThrow(/archives need vouchers/);
  });

  it('matches an untouched v3 bundle', async () => {
    const { bundle, seal } = v3();
    await expect(verifyBundle(bundle, readerOf(seal))).resolves.toMatchObject({ result: 'MATCH' });
  });

  it('refuses a v3 bundle that names another copy for a period, or leaves one out', async () => {
    const { bundle, seal } = v3();
    const swapped = structuredClone(bundle);
    swapped.manifest.archives[0].walrusBlobId = 'other-blob';
    await expect(verifyBundle(swapped, readerOf(seal))).resolves.toMatchObject({
      result: 'MISMATCH',
      mismatched: ['manifest'],
    });
    const dropped = structuredClone(bundle);
    dropped.manifest.archives.pop();
    await expect(verifyBundle(dropped, readerOf(seal))).resolves.toMatchObject({ result: 'MISMATCH' });
    const unlisted = { ...bundle, manifest: { ...bundle.manifest, archives: undefined } } as never;
    await expect(verifyBundle(unlisted, readerOf(seal))).rejects.toThrow(/Not an Octap evidence bundle/);
  });

  it('names the copies when two manifests of a period disagree only on them', async () => {
    const { bundle, seal } = v3();
    const r: EvidenceRecomputation = {
      periodId: 'p',
      sealedManifest: bundle.manifest,
      recomputedManifest: { ...bundle.manifest, archives: [archives[0]] },
      seal: bundle.seal,
      computedAt: '',
    };
    await expect(verifyRecomputation(r, readerOf(seal))).resolves.toMatchObject({
      result: 'MISMATCH',
      mismatched: ['archives'],
      reasons: ['The Walrus copy data has changed since it was sealed'],
    });
  });
});

describe('parseSeal', () => {
  it('reads the Move struct bytes, an empty previous hash as null', () => {
    const { seal } = bundleAndSeal();
    const fields = { ...seal } as Partial<OnChainSeal>;
    delete fields.transactionDigest;
    expect(parseSeal(encodeSealForTesting(fields as OnChainSeal), 'SealTx')).toEqual(seal);
    const chained = { ...(fields as OnChainSeal), previousManifestHash: 'd'.repeat(64) };
    expect(parseSeal(encodeSealForTesting(chained), null).previousManifestHash).toBe('d'.repeat(64));
  });
});
