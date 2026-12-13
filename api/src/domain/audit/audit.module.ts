import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { AuditLogService } from './audit-log.service.js';
import { GoogleDriveClient } from '#infra/clients/google/google-drive.client.js';
import { EvidenceBuilder } from './evidence-builder.service.js';
import { EvidenceDriveDelivery } from './evidence-drive.delivery.js';
import { EvidenceDriveService } from './evidence-drive.service.js';
import { EvidenceService } from './evidence.service.js';

/**
 * The audit log's read side (OCT-333), and the Owner's sealed evidence (OCT-77). Writes to the log
 * happen in each change's own transaction (`recordAudit`); sealing runs in the worker
 * (`EvidenceSealProcessor`, registered in `worker.module.ts`). The Owner's own copy in Google Drive:
 * connected here (`EvidenceDriveService`), saved by the worker (`EvidenceDriveDelivery`).
 */
@Module({
  imports: [PostgresModule],
  providers: [
    AuditLogService,
    EvidenceBuilder,
    EvidenceService,
    GoogleDriveClient,
    EvidenceDriveService,
    EvidenceDriveDelivery,
  ],
  exports: [AuditLogService, EvidenceBuilder, EvidenceService, EvidenceDriveService, EvidenceDriveDelivery],
})
export class AuditModule {}
