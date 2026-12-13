import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { csv, periodFiles, periodFolderName } from '#domain/audit/evidence-drive.files.js';
import { END, START, sealedPeriod } from './evidence-drive.fixtures.js';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
// Keeps a byte order mark, so the test sees the bytes as saved.
const text = (bytes: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);

async function files() {
  const { builder, built, period } = await sealedPeriod();
  return {
    period,
    files: periodFiles({
      organizationName: 'Sáng Coffee',
      period,
      built,
      manifest: builder.sealedManifest(period),
      bundle: builder.bundleOf(period, built),
    }),
  };
}

describe('periodFiles', () => {
  it('writes summary.json so that a plain SHA-256 of the file is the sealed hash', async () => {
    const { period, files: all } = await files();
    const summary = all.find((file) => file.name === 'summary.json')!;
    expect(sha256(summary.content)).toBe(period.manifestHash);
  });

  it("writes each records file so that its SHA-256 is its section's hash in the summary", async () => {
    const { files: all } = await files();
    const byName = new Map(all.map((file) => [file.name, file.content]));
    const summary = JSON.parse(text(byName.get('summary.json')!)) as Record<string, { sha256: string }>;
    expect(sha256(byName.get('points.jsonl')!)).toBe(summary.ledger!.sha256);
    expect(sha256(byName.get('activity.jsonl')!)).toBe(summary.audit!.sha256);
    expect(sha256(byName.get('vouchers.jsonl')!)).toBe(summary.vouchers!.sha256);
  });

  it('includes the CSV files, the bundle for the checking tool and the README, README first', async () => {
    const { files: all } = await files();
    expect(all.map((file) => file.name)).toEqual([
      'README.txt',
      'points.csv',
      'activity.csv',
      'vouchers.csv',
      'summary.json',
      'points.jsonl',
      'activity.jsonl',
      'vouchers.jsonl',
      'evidence.json',
    ]);
    const readme = text(all[0]!.content);
    expect(readme).toContain('OctaP sealed records: Sáng Coffee');
    expect(readme).toContain('https://suiscan.xyz/testnet/tx/SEALTX');
    expect(readme).toContain('npx @octap/verify evidence.json');
  });

  it('refuses to write data that does not give the sealed hash', async () => {
    const { builder, built, period } = await sealedPeriod();
    const changed = { ...period, manifestHash: 'cd'.repeat(32) };
    expect(() =>
      periodFiles({
        organizationName: 'x',
        period: changed,
        built,
        manifest: builder.sealedManifest(changed),
        bundle: builder.bundleOf(changed, built),
      }),
    ).toThrow(/does not give the sealed hash/);
  });
});

describe('csv', () => {
  it('opens right in Excel: a byte order mark, CRLF, quoted commas and quotes, no formulas', async () => {
    const { files: all } = await files();
    const points = text(all.find((file) => file.name === 'points.csv')!.content);
    expect(points.startsWith('\uFEFFConfirmed at (UTC),Type,Points')).toBe(true);
    expect(points).toContain(`,"'=HYPERLINK(""x"")",`);
    const activity = text(all.find((file) => file.name === 'activity.csv')!.content);
    expect(activity).toContain('"{""name"":""Sáng \\""Coffee\\"", Hà Nội""}"');
    expect(points.endsWith('\r\n')).toBe(true);
  });

  it('keeps numbers as numbers, negative ones included', () => {
    expect(csv<{ n: number }>([['N', (row) => row.n]], [{ n: -200 }])).toBe('\uFEFFN\r\n-200\r\n');
  });
});

describe('periodFolderName', () => {
  it('names a day by its date, and a shorter demo period by its start time', () => {
    expect(periodFolderName({ periodStart: START, periodEnd: END })).toBe('2026-12-12');
    expect(
      periodFolderName({ periodStart: new Date('2026-12-12T14:05:00Z'), periodEnd: new Date('2026-12-12T14:10:00Z') }),
    ).toBe('2026-12-12 14.05 UTC');
  });
});
