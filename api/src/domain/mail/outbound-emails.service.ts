import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { LOGO_IMAGE } from '#domain/messages/logo.js';
import { requireEnv } from '#infra/clients/require-env.js';
import { Mailer, MailError, mailConfigured, smtpReason, type Email } from '#infra/clients/mail/mailer.js';
import {
  OutboundEmailsRepository,
  type NewOutboundEmail,
  type OutboundEmailRow,
  type OutboundEmailStatus,
} from '#infra/db/repositories/outbound-emails.repository.js';

/** Tries an email gets in all, the first included, before it is given up. */
export const OUTBOUND_EMAIL_ATTEMPTS = 5;
/** The wait before each retry: after the 1st failed try, the 2nd, … */
const RETRY_WAITS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000];
/** How long one SMTP send may take before it counts as failed. */
const SEND_TIMEOUT_MS = 20_000;
/** A claim this old belongs to a process that died mid-send: the email is taken again. */
const STALE_CLAIM_MS = 5 * 60_000;

const KEY_FEATURE = 'invitation emails';

/** Whether queued email can be sent: SMTP and the key that encrypts the queue. */
export function emailQueueConfigured(): boolean {
  return mailConfigured() && !!process.env.OUTBOUND_EMAIL_KEY;
}

/**
 * Email that can wait (an invitation): queued with its text encrypted, tried once at once, then
 * by the worker with growing waits (`RETRY_WAITS_MS`) until sent or given up after
 * `OUTBOUND_EMAIL_ATTEMPTS`. A one-time code doesn't come here: it is sent within its request.
 */
@Injectable()
export class OutboundEmailsService {
  private readonly logger = new Logger(OutboundEmailsService.name);

  constructor(
    private readonly emails: OutboundEmailsRepository,
    private readonly mailer: Mailer,
  ) {}

  /**
   * A queue row for `email`, ready to insert in the caller's transaction (`queueEmail`). Its HTML is
   * sealed too; its inline images aren't kept: an HTML email is sent with OctaP's logo, the only one.
   */
  compose(email: Email, about: Pick<NewOutboundEmail, 'organizationId' | 'invitationId'>): NewOutboundEmail {
    const id = randomUUID();
    return {
      id,
      ...about,
      toAddress: email.to,
      subject: email.subject,
      sealedText: seal(id, email.text),
      sealedHtml: email.html ? seal(htmlAad(id), email.html) : null,
    };
  }

  /**
   * Sends a queued email now, waiting at most `timeoutMs`. Past that, or on a refusal, it stays
   * queued for the worker (`PENDING`), so the caller never waits long and nothing is lost. A send that
   * is still running when the wait ends is left to finish; the row is only marked once it does.
   */
  async tryNow(id: string, timeoutMs: number, now = new Date()): Promise<OutboundEmailStatus> {
    const row = await this.emails.claim(id, now);
    if (!row) return 'PENDING';
    const attempt = this.deliver(row);
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<'PENDING'>((resolve) => {
      timer = setTimeout(() => resolve('PENDING'), timeoutMs);
    });
    try {
      return await Promise.race([attempt, waited]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The worker's turn: sends every due email, a batch at a time. Returns how many were sent. */
  async sendDue(now = new Date(), batch = 20): Promise<number> {
    const rows = await this.emails.claimDue(now, new Date(now.getTime() - STALE_CLAIM_MS), batch);
    let sent = 0;
    for (const row of rows) if ((await this.deliver(row)) === 'SENT') sent++;
    return sent;
  }

  /** Sends a claimed row, then records the outcome. Never throws. */
  private async deliver(row: OutboundEmailRow): Promise<OutboundEmailStatus> {
    try {
      if (!row.sealedText) throw new MailError('nothing to send');
      const text = open(row.id, row.sealedText);
      const html = row.sealedHtml ? open(htmlAad(row.id), row.sealedHtml) : undefined;
      await this.mailer.send(
        { to: row.toAddress, subject: row.subject, text, ...(html ? { html, inlineImages: [LOGO_IMAGE] } : {}) },
        SEND_TIMEOUT_MS,
      );
      await this.emails.markSent(row.id, new Date());
      return 'SENT';
    } catch (error) {
      const reason = smtpReason(error);
      const wait = row.attempts < OUTBOUND_EMAIL_ATTEMPTS ? RETRY_WAITS_MS[row.attempts - 1] : undefined;
      const now = new Date();
      const status = await this.emails
        .markFailed(row.id, reason, wait === undefined ? null : new Date(now.getTime() + wait), now)
        .catch((cause: unknown) => {
          this.logger.error(`email ${row.id} outcome not recorded: ${String(cause)}`);
          return 'SENDING' as const;
        });
      if (status === 'FAILED') this.logger.warn(`email ${row.id} given up after ${row.attempts} tries: ${reason}`);
      return status;
    }
  }
}

function key(): Buffer {
  return Buffer.from(requireEnv('OUTBOUND_EMAIL_KEY', KEY_FEATURE), 'base64');
}

/** The HTML part's AAD: its own, so a row's text and HTML can't be swapped either. */
const htmlAad = (id: string) => `${id}:html`;

/** AES-256-GCM with the row id as AAD, so one row's text can't be moved to another. */
export function seal(id: string, text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(id));
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

export function open(id: string, sealed: string): string {
  const raw = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}
