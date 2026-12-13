import { afterEach, describe, expect, it, vi } from 'vitest';

const readFile = vi.fn();
const verifyBundle = vi.fn();
vi.mock('node:fs/promises', () => ({ readFile }));
vi.mock('../src/seal.js', () => ({ suiSealReader: vi.fn(() => ({})) }));
vi.mock('../src/verify.js', () => ({ verifyBundle }));
const verifyHistory = vi.fn();
const aggregatorBlobChecker = vi.fn((url: string) => ({ url }));
vi.mock('../src/history.js', () => ({
  verifyHistory,
  aggregatorBlobChecker,
  WALRUS_AGGREGATORS: { mainnet: 'https://agg.mainnet' },
}));

const bundle = {
  manifest: { organizationId: 'org', periodStart: 'A', periodEnd: 'B' },
  seal: { network: 'testnet' },
  ledger: [{}],
  audit: [],
};

/** Runs the CLI once with `args`; returns its exit code and output. */
async function run(...args: string[]) {
  vi.resetModules();
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
  vi.spyOn(console, 'error').mockImplementation((line: string) => void lines.push(line));
  vi.stubGlobal('process', { ...process, argv: ['node', 'octap-verify', ...args], exitCode: undefined });
  await import('../src/cli.js');
  await vi.waitFor(() => expect(process.exitCode).toBeDefined());
  return { code: process.exitCode, out: lines.join('\n') };
}

describe('octap-verify', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('exits 0 on MATCH and links the seal transaction', async () => {
    readFile.mockResolvedValue(JSON.stringify(bundle));
    verifyBundle.mockResolvedValue({ result: 'MATCH', seal: { sealedAtMs: 0, transactionDigest: 'TX' } });
    const { code, out } = await run('bundle.json', '--rpc', 'http://node');
    expect(code).toBe(0);
    expect(out).toContain('✓ MATCH — org, A → B');
    expect(out).toContain('https://suiscan.xyz/testnet/tx/TX');
  });

  it('says how many earlier copies a v3 bundle names', async () => {
    readFile.mockResolvedValue(
      JSON.stringify({
        ...bundle,
        format: 'octap.evidence/v3',
        vouchers: [{}, {}],
        manifest: { ...bundle.manifest, archives: [{}, {}, {}] },
      }),
    );
    verifyBundle.mockResolvedValue({ result: 'MATCH', seal: { sealedAtMs: 0, transactionDigest: null } });
    const { code, out } = await run('bundle.json');
    expect(code).toBe(0);
    expect(out).toContain('1 ledger facts, 0 audit facts, 2 voucher facts');
    expect(out).toContain('names 3 Walrus copies of earlier periods');
  });

  it('checks a whole history, asking the public aggregator of its Walrus network', async () => {
    const history = {
      format: 'octap.evidence.history/v1',
      organizationId: 'org',
      walrusNetwork: 'mainnet',
      periods: [],
    };
    readFile.mockResolvedValue(JSON.stringify(history));
    verifyHistory.mockResolvedValue({
      result: 'MATCH',
      periods: 3,
      copiesSealed: 2,
      copiesNotYetSealed: 1,
      copiesFound: 2,
      problems: [],
      warnings: ['1 copy is not named by a seal yet: kept after the last one'],
    });
    const ok = await run('history', 'history.json');
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('✓ MATCH — org: 3 sealed periods, 2 sealed copies, 2 found on Walrus');
    expect(ok.out).toContain('note: 1 copy is not named by a seal yet');
    expect(aggregatorBlobChecker).toHaveBeenCalledWith('https://agg.mainnet');

    verifyHistory.mockResolvedValue({
      result: 'MISMATCH',
      periods: 3,
      copiesSealed: 1,
      copiesNotYetSealed: 0,
      copiesFound: null,
      problems: ['The copy of the period D is not the one sealed'],
      warnings: [],
    });
    const bad = await run('history', 'history.json', '--no-walrus');
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('✗ MISMATCH — org: 3 sealed periods, 1 sealed copies');
    expect(bad.out).toContain('The copy of the period D is not the one sealed');
    expect(verifyHistory.mock.calls.at(-1)![2]).toEqual({ blobs: undefined });
    expect((await run('history')).code).toBe(2);
  });

  it('exits 1 on MISMATCH with its reasons', async () => {
    readFile.mockResolvedValue(JSON.stringify(bundle));
    verifyBundle.mockResolvedValue({ result: 'MISMATCH', mismatched: ['ledger'], reasons: ['changed'], seal: null });
    const { code, out } = await run('bundle.json');
    expect(code).toBe(1);
    expect(out).toContain('✗ MISMATCH (ledger)');
    expect(out).toContain('changed');
  });

  it('prints usage, and exits 2 on a missing file argument or an unreadable file', async () => {
    expect((await run()).code).toBe(2);
    expect((await run('--help')).out).toContain('Usage:');
    readFile.mockRejectedValue(new Error('ENOENT'));
    const { code, out } = await run('missing.json');
    expect(code).toBe(2);
    expect(out).toContain('ENOENT');
  });
});
