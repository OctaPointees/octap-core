#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import type { EvidenceBundle, EvidenceHistory } from '@octap/contracts';
import { WALRUS_AGGREGATORS, aggregatorBlobChecker, verifyHistory } from './history.js';
import { suiscanTransactionUrl } from './networks.js';
import { suiSealReader } from './seal.js';
import { verifyBundle } from './verify.js';

const USAGE = `Usage:
  octap-verify <bundle.json> [--rpc <url>]
  octap-verify history <history.json> [--rpc <url>] [--walrus <aggregator url> | --no-walrus]

The first checks one period's evidence bundle against its seal on Sui, read straight from a
fullnode. "history" checks an organization's whole evidence history: every seal, the chain between
them, every Walrus copy id against the seal that names it, and (unless --no-walrus) that each named
copy is still on Walrus, asked of a public aggregator.
Exits 0 on MATCH, 1 on MISMATCH, 2 on a usage or read error.`;

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  const rpcAt = args.indexOf('--rpc');
  const rpcUrl = rpcAt >= 0 ? args.splice(rpcAt, 2)[1] : undefined;
  if (args[0] === 'history') return history(args.slice(1), rpcUrl);
  const [file] = args;
  if (!file || file === '--help' || file === '-h' || args.length > 1) {
    console.log(USAGE);
    return file ? 0 : 2;
  }
  const bundle = JSON.parse(await readFile(file, 'utf8')) as EvidenceBundle;
  const result = await verifyBundle(bundle, suiSealReader(bundle.seal?.network, { rpcUrl }));
  const where = bundle.manifest
    ? `${bundle.manifest.organizationId}, ${bundle.manifest.periodStart} → ${bundle.manifest.periodEnd}`
    : file;
  if (result.result === 'MATCH' && result.seal) {
    const digest = result.seal.transactionDigest;
    console.log(`✓ MATCH — ${where}`);
    console.log(`  sealed on-chain at ${new Date(result.seal.sealedAtMs).toISOString()}`);
    const vouchers =
      bundle.format === 'octap.evidence/v1' || !bundle.vouchers ? '' : `, ${bundle.vouchers.length} voucher facts`;
    console.log(`  ${bundle.ledger.length} ledger facts, ${bundle.audit.length} audit facts${vouchers}`);
    if (bundle.format === 'octap.evidence/v3' && bundle.manifest.archives.length)
      console.log(`  names ${bundle.manifest.archives.length} Walrus copies of earlier periods`);
    if (digest) console.log(`  ${suiscanTransactionUrl(bundle.seal.network, digest)}`);
    return 0;
  }
  console.log(`✗ MISMATCH (${result.mismatched.join(', ')}) — ${where}`);
  for (const reason of result.reasons) console.log(`  ${reason}`);
  return 1;
}

async function history(args: string[], rpcUrl: string | undefined): Promise<number> {
  const noWalrus = args.includes('--no-walrus');
  const walrusAt = args.indexOf('--walrus');
  const walrusUrl = walrusAt >= 0 ? args.splice(walrusAt, 2)[1] : undefined;
  const rest = args.filter((arg) => arg !== '--no-walrus');
  const [file] = rest;
  if (!file || rest.length > 1) {
    console.log(USAGE);
    return 2;
  }
  const doc = JSON.parse(await readFile(file, 'utf8')) as EvidenceHistory;
  const network = doc.periods?.[0]?.seal?.network ?? 'testnet';
  const aggregator = walrusUrl ?? (doc.walrusNetwork ? WALRUS_AGGREGATORS[doc.walrusNetwork] : undefined);
  const result = await verifyHistory(doc, suiSealReader(network, { rpcUrl }), {
    blobs: !noWalrus && aggregator ? aggregatorBlobChecker(aggregator) : undefined,
  });
  const copies = `${result.copiesSealed} sealed copies${
    result.copiesFound === null ? '' : `, ${result.copiesFound} found on Walrus`
  }`;
  if (result.result === 'MATCH')
    console.log(`✓ MATCH — ${doc.organizationId}: ${result.periods} sealed periods, ${copies}`);
  else {
    console.log(`✗ MISMATCH — ${doc.organizationId}: ${result.periods} sealed periods, ${copies}`);
    for (const problem of result.problems) console.log(`  ${problem}`);
  }
  for (const warning of result.warnings) console.log(`  note: ${warning}`);
  return result.result === 'MATCH' ? 0 : 1;
}

// exitCode, not exit(): exiting while the gRPC connection is still closing aborts Node on Windows.
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 2;
  },
);
