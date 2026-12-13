import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { OrganizationVerificationsRepository } from '#infra/db/repositories/organization-verifications.repository.js';

const SWEEP_INTERVAL_MS = Number(process.env.VERIFICATION_EVIDENCE_SWEEP_INTERVAL_MS ?? 3_600_000);
const BATCH_SIZE = 100;

/**
 * Deletes identity data past its retention, even if no System Admin decided: eKYC photos kept for
 * review (`VERIFICATION_EVIDENCE_RETENTION_DAYS`), certificate files after their decision
 * (`CERTIFICATE_FILE_RETENTION_DAYS`, a replaced one at once), and the date of birth read from a card
 * (`VERIFICATION_DETAILS_RETENTION_DAYS`). It also sets a company verified through an authorization
letter back to `NOT_VERIFIED` once the letter expired, so its Owner sends a new one. A failed sweep logs `[identity-retention]` at error level; a
 * sweep that stops shows System Admins an `identityRetentionOverdue` open item.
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
      let files = 0;
      for (;;) {
        const deleted = await this.verifications.deleteExpiredCertificateFiles(now, BATCH_SIZE);
        files += deleted;
        if (deleted < BATCH_SIZE) break;
      }
      const stripped = await this.verifications.stripExpiredDetails(now);
      const lapsed = await this.verifications.expireAuthorizations(now);
      if (lapsed > 0) this.logger.log(`${lapsed} companies' authorization letters expired: verification needed again`);
      if (total > 0) this.logger.log(`deleted the photos of ${total} eKYC attempts past their retention`);
      if (files > 0) this.logger.log(`deleted ${files} certificate files past their retention`);
      if (stripped > 0) this.logger.log(`removed the date of birth from ${stripped} eKYC attempts`);
      total += files;
    } catch (error: unknown) {
      this.logger.error(`[identity-retention] sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.sweeping = false;
    }
    return total;
  }
}
