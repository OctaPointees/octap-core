import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { IdentityAlertsRepository } from '#infra/db/repositories/identity-alerts.repository.js';
import { emailQueueConfigured, OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';

const POLL_INTERVAL_MS = Number(process.env.IDENTITY_ALERT_EMAIL_INTERVAL_MS ?? 60_000);
/** The "files past their retention" email goes at most this often while it lasts. */
const OVERDUE_REMINDER_MS = 24 * 3_600_000;

/** Who gets identity alerts by email: `IDENTITY_ALERT_EMAIL`, comma-separated. */
export function identityAlertRecipients(): string[] {
  return (process.env.IDENTITY_ALERT_EMAIL ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter((address) => address.includes('@'));
}

type AlertRow = Awaited<ReturnType<IdentityAlertsRepository['unemailed']>>[number];

/** An alert's email: what happened, who, where, and where to resolve it. Never a file or a CCCD. */
export function alertEmailText(alert: AlertRow): { subject: string; text: string } {
  const who = alert.actorEmail ?? 'an unknown account';
  const where = alert.organizationName ? ` (${alert.organizationName})` : '';
  const detail = (alert.detail ?? {}) as { reads?: number; minutes?: number; file?: string };
  const what =
    alert.kind === 'MANY_READS'
      ? `${who} looked at identity files ${detail.reads ?? 'many'} times within ${detail.minutes ?? 60} minutes.`
      : `${who} looked at ${detail.file === 'certificate' ? 'the registration certificate' : 'eKYC photos'} of an organization${where} that is not waiting for review.`;
  return {
    subject: `[OctaP] Identity alert: ${alert.kind === 'MANY_READS' ? 'many looks at identity files' : 'a look outside a review'}`,
    text: [
      what,
      `Raised ${alert.createdAt.toISOString()}.`,
      '',
      'Check it in the admin console: Onboarding, Identity access. Another System Admin resolves it there with what they found.',
    ].join('\n'),
  };
}

export function overdueEmailText(overdue: { photos: number; certificates: number; since: Date | null }) {
  return {
    subject: '[OctaP] Identity files past their retention are still stored',
    text: [
      `${overdue.photos} sets of eKYC photos and ${overdue.certificates} certificate files should have been deleted${overdue.since ? ` since ${overdue.since.toISOString()}` : ''}.`,
      'The retention sweep in the worker has stopped or fails: look for [identity-retention] in the worker logs.',
      'They are deleted on the next sweep that succeeds. This email repeats once a day while they remain.',
    ].join('\n'),
  };
}

/**
 * Emails identity alerts to `IDENTITY_ALERT_EMAIL` through the outbound email queue: each new
 * `identity_data_alerts` row once, and files the retention sweep left behind at most once a day.
 * Does nothing without the recipients or without email delivery (SMTP_*, OUTBOUND_EMAIL_KEY); the
 * alerts still show in the admin console.
 */
@Injectable()
export class IdentityAlertEmailWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IdentityAlertEmailWorker.name);
  private timer?: NodeJS.Timeout;
  private polling = false;
  private lastOverdueEmail = 0;

  constructor(
    private readonly alerts: IdentityAlertsRepository,
    private readonly emails: OutboundEmailsService,
  ) {}

  onModuleInit(): void {
    if (identityAlertRecipients().length === 0 || !emailQueueConfigured()) {
      this.logger.log('identity alerts are not emailed (IDENTITY_ALERT_EMAIL, SMTP_*, OUTBOUND_EMAIL_KEY)');
      return;
    }
    this.timer = setInterval(() => void this.pollOnce(), POLL_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass; returns how many emails it queued. Public for tests; the interval calls it. */
  async pollOnce(now = new Date()): Promise<number> {
    const to = identityAlertRecipients();
    if (this.polling || to.length === 0 || !emailQueueConfigured()) return 0;
    this.polling = true;
    let queued = 0;
    try {
      const pending = await this.alerts.unemailed();
      if (pending.length > 0) {
        const emails = pending.flatMap((alert) =>
          to.map((address) => this.emails.compose({ to: address, ...alertEmailText(alert) }, {})),
        );
        await this.alerts.queueAlertEmails(
          pending.map((alert) => alert.id),
          emails,
          now,
        );
        queued += emails.length;
      }
      const overdue = await this.alerts.overdue(undefined, now);
      if (overdue.photos + overdue.certificates > 0 && now.getTime() - this.lastOverdueEmail >= OVERDUE_REMINDER_MS) {
        const text = overdueEmailText(overdue);
        const emails = to.map((address) => this.emails.compose({ to: address, ...text }, {}));
        await this.alerts.queueEmails(emails);
        this.lastOverdueEmail = now.getTime();
        queued += emails.length;
      }
    } catch (error: unknown) {
      this.logger.error(`identity alert email failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.polling = false;
    }
    return queued;
  }
}
