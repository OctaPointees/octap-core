import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { OrganizationVerificationsRepository } from '#infra/db/repositories/organization-verifications.repository.js';

const SWEEP_INTERVAL_MS = Number(process.env.VERIFICATION_EVIDENCE_SWEEP_INTERVAL_MS ?? 3_600_000);
const BATCH_SIZE = 100;

/**
 * Deletes eKYC photos kept for review once past their retention (`VERIFICATION_EVIDENCE_RETENTION_DAYS`),
 * even if no System Admin decided: biometric data is not kept longer than it is needed for.
 */
@Injectable()
export class VerificationEvidenceRetentionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VerificationEvidenceRetentionWorker.name);
  private timer?: NodeJS.Timeout;
  private sweeping = false;

  constructor(private readonly verifications: OrganizationVerificationsRepository) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.sweepOnce(), SWEEP_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One sweep; returns how many attempts' photos it deleted. Public for tests; the interval calls it. */
  async sweepOnce(now = new Date()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    let total = 0;
    try {
      for (;;) {
        const deleted = await this.verifications.deleteExpiredEvidence(now, BATCH_SIZE);
        total += deleted;
        if (deleted < BATCH_SIZE) break;
      }
      if (total > 0) this.logger.log(`deleted the photos of ${total} eKYC attempts past their retention`);
    } catch (error: unknown) {
      this.logger.error(`sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.sweeping = false;
    }
    return total;
  }
}
