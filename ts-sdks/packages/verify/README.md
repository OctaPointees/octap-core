# @octap/verify

Checks an Octap audit evidence bundle against its seal on Sui, without trusting Octap.

Octap seals each organization's points ledger, audit log and voucher writes once per period (a UTC day by default), by writing
the hash of that day's facts on Sui. An Owner downloads a day's evidence bundle from the console
(`GET /v1/console/organizations/:organizationId/evidence/:periodId/bundle`) and hands the file to an
auditor. This package recomputes every hash from the facts in the file, reads the seal straight from
a Sui fullnode, and says whether they agree. It trusts nothing in the file except the facts
themselves, and no Sui package except the one it ships for that network.

## Command line

```bash
npx @octap/verify bundle.json
# or: npm install -g @octap/verify && octap-verify bundle.json
```

```text
✓ MATCH — <organizationId>, 2026-11-25T00:00:00.000Z → 2026-11-26T00:00:00.000Z
  sealed on-chain at 2026-11-26T00:05:12.000Z
  1520 ledger facts, 84 audit facts, 37 voucher facts
  https://suiscan.xyz/testnet/tx/<digest>
```

| Option | Meaning |
| --- | --- |
| `--rpc <url>` | Read the seal from this Sui fullnode (gRPC) instead of the network's public one |

| Exit code | Meaning |
| --- | --- |
| `0` | MATCH: the facts are the ones sealed on Sui |
| `1` | MISMATCH: each reason is printed |
| `2` | Usage error, or the file or the seal could not be read |

## In code

```ts
import { suiSealReader, verifyBundle } from '@octap/verify';

const result = await verifyBundle(bundle, suiSealReader(bundle.seal.network));
if (result.result === 'MISMATCH') console.log(result.mismatched, result.reasons);
```

A `MISMATCH` names what disagrees:

| `mismatched` | Meaning |
| --- | --- |
| `ledger`, `audit`, `vouchers` | That section's facts are not the ones sealed |
| `archives` | (Recomputation only) the Walrus copies OctaP's record names are not the ones sealed |
| `manifest` | The manifest is not the one sealed: another organization, period, chain link or copy list |
| `seal` | There is no genuine seal at that id |

`verifyRecomputation` checks the recomputation the console's Verify button asks Core for, in the
same way. `buildManifest`, `manifestHash`, `canonicalJson` and `sha256Hex` are exported, so you can
rebuild the hashes yourself.

## A whole history

```sh
npx @octap/verify history octap-evidence-history-<organization>.json
```

The Owner downloads the file from the Console's Audit page ("Download full history"). The check
trusts nothing in it:

- every period's manifest is checked against its seal, read straight from Sui;
- the periods must form one unbroken chain from the organization's first seal up to its latest seal,
  read from the registry on Sui. A file cut short could leave out the seal that names a swapped copy,
  so a history downloaded before the latest seal must be downloaded again;
- every Walrus copy id must be the one a later seal names (manifest v3), and every copy a seal names
  must be in the file;
- every named copy must still be on Walrus. A public aggregator is asked with `HEAD`, so nothing is
  downloaded. Use `--walrus <url>` for another aggregator, or `--no-walrus` to skip this check.

A copy kept after the last seal is not named by any seal yet. It is reported as a note, not as a
mismatch. Opening a copy needs its decryption key; proving that a copy exists and is the sealed one
does not. In code: `verifyHistory(history, suiSealReader('testnet'), { blobs: aggregatorBlobChecker(url) })`.

## Formats

A period keeps the format it was sealed in, and every format verifies:

| Bundle `format` | Manifest `format` | Sections |
| --- | --- | --- |
| `octap.evidence/v1` | `octap.evidence.manifest/v1` | `ledger`, `audit` |
| `octap.evidence/v2` | `octap.evidence.manifest/v2` | `ledger`, `audit`, `vouchers` |
| `octap.evidence/v3` | `octap.evidence.manifest/v3` | `ledger`, `audit`, `vouchers`, and the manifest's `archives` |

`vouchers` holds one fact per voucher chain write on a member's copy: `GRANT`, `CLAIM`, `USE` (one per
copy) and `REFUND`, each with its Sui digest and confirmation time.

A v3 manifest's `archives` names the encrypted Walrus copies of earlier periods that reached Walrus
since the last seal, oldest first: `{ periodStart, walrusBlobId }`. A blob id is a content address,
so once a later seal names a copy, nobody can swap that copy for another file, or claim it never
existed, without the manifest no longer matching its seal. A copy is named by exactly one later
seal, and a period never names its own copy.

## Networks

The seal package is pinned per network in `AUDIT_NETWORKS`. A bundle names the network its seal is
on, never which package to believe. Only `testnet` is published for now. A bundle sealed on any
other network is refused, and the command exits with code `2`.
