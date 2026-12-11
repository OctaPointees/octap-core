# Changelog

## 0.2.0

Needs `@octap/contracts` 0.6.8 or later.

### Added

- Evidence format v2 (`octap.evidence/v2`, manifest `octap.evidence.manifest/v2`): a `vouchers` section
  with one fact per voucher chain write on a member's copy (`GRANT`, `CLAIM`, `USE`, `REFUND`), and
  reversals mirrored on the chain in the ledger section. `verifyBundle` and `verifyRecomputation` check
  both formats: a period keeps the format it was sealed in, so v1 files still verify.
- `buildManifest` builds v2 when given `vouchers`, v1 otherwise. `MANIFEST_FORMAT_V2`,
  `BUNDLE_FORMAT_V2` and the `EvidenceSectionName` type are exported.
- `mismatched` may name `vouchers`. The command line also counts a v2 file's voucher facts.

### Changed

- `differingSections` names no section when the two manifests are of different formats; the
  manifests themselves differ (`manifest`).
