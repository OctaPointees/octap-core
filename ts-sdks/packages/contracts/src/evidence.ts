/**
 * Audit evidence (OCT-77). At the end of each period, Core seals each organization's activity on
 * Sui: its confirmed ledger facts, its audit log rows and (from manifest v2) its voucher chain
 * writes, hashed into a manifest. From manifest v3 a seal also names the Walrus copies of earlier
 * periods that reached Walrus since the last seal, so a copy cannot be swapped or dropped unseen.
 * A period keeps the format it was sealed in: periods sealed before v2 stay v1 and still verify.
 * Anyone holding a
 * period's bundle can check it against that seal without trusting OctaP (`@octap/verify`).
 *
 * `GET /v1/console/organizations/{organizationId}/evidence…`, Owner only.
 */

/** `SEALING` while the seal is on its way to the chain, then `SEALED` for good. */
export type EvidencePeriodStatus = 'SEALING' | 'SEALED';

/**
 * The encrypted copy on Walrus. `DISABLED` when this deployment keeps no copy, `SKIPPED` for an empty
 * period. `MISMATCH` when the period's data no longer matched its seal at copy time: no copy is kept,
 * because it would not be the data that was sealed.
 */
export type EvidenceArchiveStatus = 'PENDING' | 'ARCHIVED' | 'DISABLED' | 'SKIPPED' | 'MISMATCH';

/**
 * One loyalty transaction confirmed on-chain during the period. Only facts that never change once
 * confirmed: no status (a reversal is its own fact, in the period it happened) and no checkpoint
 * (filled in later by the indexer).
 *
 * The same in v1 and v2. A reversal mirrored on the chain afterwards (OCT-50) is here once its
 * mirror lands, under the chain transaction linked to it then.
 */
export interface EvidenceLedgerFact {
  id: string;
  type: string;
  pointsAmount: number;
  purchaseAmount: number | null;
  /** The member's id in the organization. */
  memberId: string;
  receiptReference: string | null;
  /** On a REVERSAL, the transaction it reverses. */
  reversesTransactionId: string | null;
  /** The Sui transaction that carried it. */
  digest: string;
  confirmedAt: string;
}

/** One audit log row of the period (OCT-333). Append-only, so it never changes. */
export interface EvidenceAuditFact {
  id: string;
  occurredAt: string;
  actorType: string;
  actorId: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  requestId: string | null;
  changes: Record<string, unknown> | null;
}

/**
 * What a voucher chain write did to one member's copy:
 * - `GRANT`: given for free: an API grant, a console give, a reissue, or a member's claim of a
 *   voucher that costs no points.
 * - `CLAIM`: claimed with points; `transactionId` is the REDEEM that paid, in the ledger section.
 * - `USE`: used. A use of several copies in one transaction gives one fact per copy.
 * - `REFUND`: a paid claim given back; `transactionId` is the REVERSAL, in the ledger section.
 */
export type EvidenceVoucherFactKind = 'GRANT' | 'CLAIM' | 'USE' | 'REFUND';

/**
 * One voucher chain write confirmed during the period (manifest v2), in confirmation order. Only
 * fields that never change once confirmed: no copy status, no serial.
 */
export interface EvidenceVoucherFact {
  kind: EvidenceVoucherFactKind;
  voucherCopyId: string;
  voucherId: string;
  /** The member's id in the organization. */
  memberId: string;
  /** For `CLAIM` and `REFUND`, the points transaction; null for `GRANT` and `USE`. */
  transactionId: string | null;
  /** The Sui transaction that carried it. */
  digest: string;
  confirmedAt: string;
}

export interface EvidenceSection {
  count: number;
  /** sha256 (hex) of the section's facts, one canonical JSON line each. */
  sha256: string;
}

/** What is sealed: its sha256 is the seal's `manifest_hash`. */
export interface EvidenceManifestV1 {
  format: 'octap.evidence.manifest/v1';
  organizationId: string;
  periodStart: string;
  periodEnd: string;
  ledger: EvidenceSection;
  audit: EvidenceSection;
  /** The organization's previous sealed manifest, null on its first. */
  previousManifestHash: string | null;
}

/** v1 with a section for the period's voucher chain writes. */
export interface EvidenceManifestV2 extends Omit<EvidenceManifestV1, 'format'> {
  format: 'octap.evidence.manifest/v2';
  vouchers: EvidenceSection;
}

/** An earlier period's Walrus copy, as a later seal names it. */
export interface EvidenceArchiveAnchor {
  /** The start of the period the copy is of. */
  periodStart: string;
  /** The copy's Walrus blob id: a content address, so it names exactly one file. */
  walrusBlobId: string;
}

/**
 * v2 with the Walrus copies of earlier periods that reached Walrus since the last seal, oldest
 * first. Each copy is named by exactly one later seal.
 */
export interface EvidenceManifestV3 extends Omit<EvidenceManifestV2, 'format'> {
  format: 'octap.evidence.manifest/v3';
  archives: EvidenceArchiveAnchor[];
}

/** A period's manifest, in the format it was sealed in. */
export type EvidenceManifest = EvidenceManifestV1 | EvidenceManifestV2 | EvidenceManifestV3;

/** Where a period's seal is on Sui. */
export interface EvidenceSealReference {
  network: string;
  packageId: string;
  sealObjectId: string;
  transactionDigest: string;
  sealedAt: string;
}

/** The file an Owner downloads and hands to an auditor. The same period always gives the same file. */
export interface EvidenceBundleV1 {
  format: 'octap.evidence/v1';
  manifest: EvidenceManifestV1;
  manifestHash: string;
  seal: EvidenceSealReference;
  ledger: EvidenceLedgerFact[];
  audit: EvidenceAuditFact[];
}

/** The file of a period sealed as v2: also its voucher facts. */
export interface EvidenceBundleV2 extends Omit<EvidenceBundleV1, 'format' | 'manifest'> {
  format: 'octap.evidence/v2';
  manifest: EvidenceManifestV2;
  vouchers: EvidenceVoucherFact[];
}

/** The file of a period sealed as v3. */
export interface EvidenceBundleV3 extends Omit<EvidenceBundleV2, 'format' | 'manifest'> {
  format: 'octap.evidence/v3';
  manifest: EvidenceManifestV3;
}

/** A period's file, in the format the period was sealed in. */
export type EvidenceBundle = EvidenceBundleV1 | EvidenceBundleV2 | EvidenceBundleV3;

export interface EvidencePeriodSummary {
  id: string;
  periodStart: string;
  periodEnd: string;
  ledgerCount: number;
  auditCount: number;
  /** Voucher facts sealed; null on a period sealed as v1, before vouchers were sealed. */
  voucherCount: number | null;
  status: EvidencePeriodStatus;
  archiveStatus: EvidenceArchiveStatus;
  /** When the period's folder reached the Owner's Google Drive; null while not saved there. */
  driveSavedAt: string | null;
  /**
   * OctaP's own last check of the period against its seal: `MATCH`, `MISMATCH` (the data changed
   * after sealing), or null before the first check. Every sealed period is checked about once a day.
   */
  checkResult: EvidenceCheckResult | null;
  checkedAt: string | null;
}

export type EvidenceCheckResult = 'MATCH' | 'MISMATCH';

export interface EvidencePeriodPage {
  /** The end of the organization's latest sealed period, null before its first. */
  sealedThrough: string | null;
  /** How many periods are sealed. */
  periodCount: number;
  /** How many sealed periods OctaP's last daily check found changed since sealing. */
  changedPeriodCount: number;
  /** When OctaP last checked a sealed period of the organization, null before any check. */
  lastCheckedAt: string | null;
  /** Newest first. */
  items: EvidencePeriodSummary[];
  nextCursor: string | null;
}

export interface EvidencePeriodDetail extends EvidencePeriodSummary {
  manifestHash: string;
  previousManifestHash: string | null;
  /** Null while SEALING. */
  seal: EvidenceSealReference | null;
  archive: {
    status: EvidenceArchiveStatus;
    walrusBlobId: string | null;
    archivedAt: string | null;
    /**
     * The later period whose seal names this copy (manifest v3), null until one does. Only then is
     * the copy's id itself under a seal.
     */
    anchoredIn: { periodId: string; periodStart: string } | null;
  };
}

/**
 * For the Console's Verify button: the manifest as sealed, and the same period recomputed from the
 * database now. The browser checks both against the seal read straight from Sui
 * (`verifyRecomputation` in `@octap/verify`), so the verdict never rests on OctaP's word.
 */
export interface EvidenceRecomputation {
  periodId: string;
  sealedManifest: EvidenceManifest;
  recomputedManifest: EvidenceManifest;
  /** Null while SEALING: there is nothing on-chain to check against yet. */
  seal: EvidenceSealReference | null;
  computedAt: string;
}

/** One sealed period in an organization's evidence history. */
export interface EvidenceHistoryPeriod {
  /** As sealed. */
  manifest: EvidenceManifest;
  manifestHash: string;
  seal: EvidenceSealReference;
  /** The period's own copy: where OctaP says it is. A later period's seal says whether that is so. */
  archive: { status: EvidenceArchiveStatus; walrusBlobId: string | null };
}

/**
 * Every sealed period of an organization, oldest first, as one file for an auditor
 * (`npx @octap/verify history <file>`). Nothing in it is taken on trust: each manifest is checked
 * against its seal on Sui, the chain of seals for gaps, each copy id against the later seal that
 * names it, and each named copy against Walrus.
 */
export interface EvidenceHistory {
  format: 'octap.evidence.history/v1';
  organizationId: string;
  exportedAt: string;
  /** The Walrus network the copies are on, null when no period has a copy. */
  walrusNetwork: string | null;
  periods: EvidenceHistoryPeriod[];
}

/** Newest first. `limit` 1–100 (default 30), `cursor` from the last page's `nextCursor`. */
export interface EvidencePeriodQuery {
  limit?: number;
  cursor?: string;
}

/**
 * The Owner's own copy in Google Drive: after each seal, Core saves the period's folder there
 * (the summary that is sealed, its records, CSV files to read them, and how to check them without
 * OctaP). `GET /v1/console/organizations/{organizationId}/evidence/drive`, Owner only.
 *
 * - `NOT_CONNECTED`: no Drive is connected.
 * - `CHOOSING_FOLDER`: Google access is given; nothing is saved until the Owner chooses where
 *   (`PUT …/evidence/drive/folder`).
 * - `CONNECTED`: Core saves each sealed period there.
 * - `BROKEN`: saving stopped (access removed, the folder deleted, the Owner changed); `problem` says
 *   why. Choosing a folder again, or connecting again, saves every sealed period into a new folder.
 */
export type EvidenceDriveState = 'NOT_CONNECTED' | 'CHOOSING_FOLDER' | 'CONNECTED' | 'BROKEN';

export interface EvidenceDriveStatus {
  /** False when this deployment cannot save to Google Drive at all. */
  available: boolean;
  state: EvidenceDriveState;
  /** The Google account the folder is in. */
  accountEmail: string | null;
  /**
   * Whether the Owner can pick a folder or shared drive in Google's picker
   * (`POST …/evidence/drive/picker`). False: they can only save to their My Drive.
   */
  folderPicker: boolean;
  /** Opens the "OctaP records" folder in Google Drive. */
  folderUrl: string | null;
  /** Where the folder is, in words: the chosen folder's or shared drive's name, or "My Drive". */
  locationName: string | null;
  /** Whether it is in a shared drive (the company's), not the account's own My Drive. */
  inSharedDrive: boolean;
  connectedAt: string | null;
  /** The latest period saved, and when. */
  lastSavedPeriodStart: string | null;
  lastSavedAt: string | null;
  /** Sealed periods not saved yet. */
  pendingCount: number;
  /** Why saving stopped, in words for the Owner; null unless `BROKEN`. */
  problem: string | null;
}

/**
 * `POST …/evidence/drive/connect`. `returnUrl` is the console page Google sends the Owner back to,
 * with `?drive=` set to `connected`, `cancelled`, `no-permission`, `not-owner` or `failed`.
 */
export interface EvidenceDriveConnectRequest {
  returnUrl: string;
}

/** Where to send the Owner to allow OctaP to save to their Drive. */
export interface EvidenceDriveConnectStart {
  url: string;
}

/**
 * `POST …/evidence/drive/picker`: what the console's Google picker needs to let the Owner choose a
 * folder or shared drive. `accessToken` is short-lived and reaches only what OctaP made or the
 * Owner picks (Drive's `drive.file`). Owner only, and only their own grant.
 */
export interface EvidenceDrivePickerSession {
  accessToken: string;
  /** The picker's browser key: restricted to the console's sites, not a secret. */
  apiKey: string;
  /** The Google Cloud project number. */
  appId: string;
}

/**
 * `PUT …/evidence/drive/folder`: where to save. `folderId` is a folder or shared drive the Owner
 * picked; null saves to the account's My Drive. Core makes an "OctaP records" folder inside it and
 * saves every sealed period there, also when the Owner changes folder later.
 */
export interface EvidenceDriveFolderRequest {
  folderId: string | null;
}
