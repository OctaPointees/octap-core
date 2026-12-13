---
title: Verify a sealed day
description: Let an auditor check a day of points and audit records against its seal on Sui, without an OctaP account and without trusting OctaP.
---

Once a period ends (a UTC day by default), OctaP seals each organization's points ledger and audit log for that period: it writes the hash of the period's facts on Sui, chained to the period before. An auditor can then check that the records they were given are exactly the ones that were sealed. They need no OctaP account, and the check trusts nothing from OctaP except the facts in the file.

## 1. The Owner downloads the day

In the console, the Owner opens **Audit → Sealed records**, picks a sealed day and selects **Download for auditor**. The file is the day's evidence bundle, the same one a server can fetch with `GET /v1/console/organizations/:organizationId/evidence/:periodId/bundle`. The Owner sends the file to the auditor.

## 2. The auditor runs one command

On any computer with Node.js 20 or later:

```bash
npx @octap/verify bundle.json
```

[`@octap/verify`](https://www.npmjs.com/package/@octap/verify) recomputes every hash from the facts in the file, then reads the seal straight from a Sui full node over gRPC. To read it from a node the auditor runs or chooses, add `--rpc <url>`.

## 3. Read the result

```text
✓ MATCH — <organizationId>, 2026-11-25T00:00:00.000Z → 2026-11-26T00:00:00.000Z
  sealed on-chain at 2026-11-26T00:05:12.000Z
  1520 ledger facts, 84 audit facts
  https://suiscan.xyz/<network>/tx/<digest>
```

| Exit code | Result | Meaning |
| --- | --- | --- |
| `0` | **MATCH** | The records in the file are the ones sealed. The output names the organization, the period, the seal time, the number of facts and a Suiscan link to the seal |
| `1` | **MISMATCH** | Something disagrees, and the output says what (table below) |
| `2` | Could not check | The file could not be read, the seal could not be read, or the bundle names a network `@octap/verify` does not support |

A mismatch names the part that disagrees:

| Part | Meaning |
| --- | --- |
| `ledger`, `audit` | That section's facts are not the ones sealed: a record was added, removed or changed |
| `manifest` | The bundle claims another organization, another period or another link in the chain |
| `seal` | There is no genuine seal at the id the bundle gives |

## Without any OctaP tool: from the Owner's Google Drive

An Owner can connect their Google Drive on the **Audit** page. After each seal, OctaP saves the period there, one folder per day, in the Owner's own account:

| File | What it is |
| --- | --- |
| `points.csv`, `activity.csv`, `vouchers.csv` | The records, to read in Excel |
| `summary.json` | The summary that was sealed. Its SHA-256 is the seal's `manifest_hash` |
| `points.jsonl`, `activity.jsonl`, `vouchers.jsonl` | The records exactly as sealed. Each one's SHA-256 is its section's `sha256` in `summary.json` (`ledger`, `audit`, `vouchers`) |
| `evidence.json` | The bundle, for `npx @octap/verify` |
| `README.txt` | These steps, with the link to that day's seal |

`history.json`, next to the day folders, is the whole history, for `npx @octap/verify history history.json`.

So the check needs nothing from OctaP: no account, no tool, not even the OctaP website.

1. Open the seal on a public Sui explorer (the link is in `README.txt`) and note `manifest_hash` in its `EvidenceSealed` event.
2. Compute the SHA-256 of `summary.json` with what the computer already has: `shasum -a 256 summary.json` (Mac or Linux), or `Get-FileHash summary.json -Algorithm SHA256` (Windows PowerShell). An explorer may show the hash as hex or as base64; `README.txt` gives the command for both forms.
3. They must be the same. Then check each `.jsonl` file against its section in `summary.json` the same way.

A file in the Drive that someone changed, OctaP included, no longer gives the sealed hash. Google also keeps every file's change history.

## What the check proves, and what it doesn't

- It proves the records of a sealed day have not changed since they were sealed. Because each day is chained to the one before, a day also can't be swapped for another without the check showing it.
- It does not prove that what was recorded was true in the first place. If a merchant system reports an order amount wrongly, the seal records that same amount.
- Records written after the last seal are not covered until the next one.
- Reading an old seal needs a full node that still holds that history. Public full nodes may prune old transactions; an archive node or the auditor's own node avoids that, through `--rpc`.

## In code

The same check is available as a library, for example in an audit pipeline:

```ts
import { suiSealReader, verifyBundle } from '@octap/verify';

const result = await verifyBundle(bundle, suiSealReader(bundle.seal.network));
if (result.result === 'MISMATCH') console.log(result.mismatched, result.reasons);
```
