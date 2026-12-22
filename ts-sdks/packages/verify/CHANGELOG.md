# Changelog

## Unreleased

## 0.3.4

Widens the `@octap/contracts` range to `^0.11.0`. No code change.

## 0.3.3

- Widens the `@octap/contracts` range to `^0.10.0`. No code change.

## 0.3.2

- Widens the `@octap/contracts` range to `^0.9.0`. No code change.

## 0.3.1

Needs `@octap/contracts` 0.7.0 or later. No code change: just the new minimum.

## 0.3.0

Needs `@octap/contracts` 0.6.10 or later.

### Added

- Evidence format v3 (`octap.evidence/v3`, manifest `octap.evidence.manifest/v3`): v2 plus
  `archives`, the Walrus copies of earlier periods that reached Walrus since the last seal, each
  named by its blob id. Once a later seal names a copy, swapping or dropping it shows: a file or a
  record that names another copy no longer hashes to the seal. v1 and v2 files still verify.
- `buildManifest` builds v3 when given `archives` (with `vouchers`), and refuses `archives` without
  `vouchers`. `MANIFEST_FORMAT_V3` and `BUNDLE_FORMAT_V3` are exported.
- `verifyHistory` and `octap-verify history <file>`: check an organization's whole evidence history
  (the Console's "Download full history" file) without trusting OctaP. Every manifest must match its
  seal on Sui, the periods must form one unbroken chain from the first seal to the latest one in the
  registry, every copy id must be the
  one a later seal names, and, unless `--no-walrus`, every named copy must still be on Walrus
  (`aggregatorBlobChecker`, a `HEAD` to a public aggregator; `WALRUS_AGGREGATORS`). `HISTORY_FORMAT`,
  `BlobChecker` and `HistoryVerification` are exported. `SealReader` gains an optional
  `latestSealId`, which `suiSealReader` reads from the registry and `verifyHistory` requires.
- `EvidenceSectionName` and `mismatched` may name `archives`. The command line also says how many
  earlier copies a v3 file names.

## 0.2.0

Needs `@octap/contracts` 0.6.8 or later.

### Added

- Evidence format v2 (`octap.evidence/v2`, manifest `octap.evidence.manifest/v2`): a `vouchers` section
  with one fact per voucher chain write on a member's copy (`GRANT`, `CLAIM`, `USE`, `REFUND`).
  `verifyBundle` and `verifyRecomputation` check both formats: a period keeps the format it was sealed
  in, so v1 files still verify.
- `buildManifest` builds v2 when given `vouchers`, v1 otherwise. `MANIFEST_FORMAT_V2`,
  `BUNDLE_FORMAT_V2` and the `EvidenceSectionName` type are exported.
- `mismatched` may name `vouchers`. The command line also counts a v2 file's voucher facts.

### Changed

- `differingSections` names no section when the two manifests are of different formats; the
  manifests themselves differ (`manifest`).
