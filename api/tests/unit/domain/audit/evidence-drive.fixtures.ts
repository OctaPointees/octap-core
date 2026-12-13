import type { EvidenceAuditFact, EvidenceLedgerFact, EvidenceVoucherFact } from '@octap/contracts';
import { EvidenceBuilder } from '#domain/audit/evidence-builder.service.js';
import type { EvidencePeriodRow, EvidenceRepository } from '#infra/db/repositories/evidence.repository.js';

export const ORG = '0b6c2f1e-1111-4222-8333-444455556666';
export const START = new Date('2026-12-12T00:00:00.000Z');
export const END = new Date('2026-12-13T00:00:00.000Z');

export const LEDGER: EvidenceLedgerFact[] = [
  {
    id: 'tx-1',
    type: 'EARN',
    pointsAmount: 120,
    purchaseAmount: 120000,
    memberId: 'member-1',
    receiptReference: '=HYPERLINK("x")',
    reversesTransactionId: null,
    digest: 'DIGEST1',
    confirmedAt: '2026-12-12T03:00:00.000Z',
  },
];
export const AUDIT: EvidenceAuditFact[] = [
  {
    id: 'audit-1',
    occurredAt: '2026-12-12T04:00:00.000Z',
    actorType: 'USER',
    actorId: 'user-1',
    action: 'program.updated',
    targetType: 'organization',
    targetId: ORG,
    requestId: null,
    changes: { name: 'Sáng "Coffee", Hà Nội' },
  },
];
export const VOUCHERS: EvidenceVoucherFact[] = [
  {
    kind: 'GRANT',
    voucherCopyId: 'copy-1',
    voucherId: 'voucher-1',
    memberId: 'member-1',
    transactionId: null,
    digest: 'DIGEST2',
    confirmedAt: '2026-12-12T05:00:00.000Z',
  },
];

/** A builder over fixed facts, and a sealed period row whose hashes are exactly theirs. */
export async function sealedPeriod(overrides: Partial<EvidencePeriodRow> = {}) {
  const facts = {
    ledgerFacts: async () => structuredClone(LEDGER),
    auditFacts: async () => structuredClone(AUDIT),
    voucherFacts: async () => structuredClone(VOUCHERS),
  };
  const builder = new EvidenceBuilder(facts as unknown as EvidenceRepository);
  const built = await builder.build({} as never, ORG, START, END, null, { archives: [] });
  const period: EvidencePeriodRow = {
    id: '9a1b2c3d-1111-4222-8333-444455556666',
    organizationId: ORG,
    periodStart: START,
    periodEnd: END,
    ledgerCount: built.manifest.ledger.count,
    ledgerHash: built.manifest.ledger.sha256,
    auditCount: built.manifest.audit.count,
    auditHash: built.manifest.audit.sha256,
    voucherCount: VOUCHERS.length,
    voucherHash: 'vouchers' in built.manifest ? built.manifest.vouchers.sha256 : null,
    archiveAnchors: [],
    previousManifestHash: null,
    manifestHash: built.manifestHash,
    status: 'SEALED',
    network: 'testnet',
    sealObjectId: '0xseal',
    sealDigest: 'SEALTX',
    sealedAt: new Date('2026-12-13T00:10:00.000Z'),
    archiveStatus: 'ARCHIVED',
    archiveFileId: 'f1',
    walrusBlobId: 'blob-1',
    archivedAt: new Date('2026-12-13T00:12:00.000Z'),
    archiveError: null,
    anchoredInPeriodId: null,
    driveFolderId: null,
    driveSavedAt: null,
    checkMatches: null,
    checkedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
  return { builder, built, period, facts };
}
