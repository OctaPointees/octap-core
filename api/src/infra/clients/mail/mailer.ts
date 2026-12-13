import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
import { requireEnv } from '../require-env.js';

/** One email: plain text, from `MAIL_FROM`. */
export interface Email {
  to: string;
  subject: string;
  text: string;
}

/** Sending failed or took too long. `message` is safe to log; it never holds the email's text. */
/** Why an email wasn't sent, without the address or the server's text (it may quote the address). */
export class MailError extends Error {
  constructor(
    message: string,
    /** No answer in time: the server may still deliver it. */
    readonly timedOut = false,
  ) {
    super(message);
  }
}

/** `SMTP 550` or the transport's code (`ECONNECTION`): never the server's text, which may name the recipient. */
export function smtpReason(error: unknown): string {
  if (error instanceof MailError) return error.message;
  const fields = (error ?? {}) as { responseCode?: unknown; code?: unknown };
  if (typeof fields.responseCode === 'number') return `SMTP ${fields.responseCode}`;
  if (typeof fields.code === 'string' && /^[A-Z_]{2,40}$/.test(fields.code)) return fields.code;
  return 'unknown error';
}

const FEATURE = 'email delivery';

/** Whether SMTP is set up: host, port, user, password and sender. */
export function mailConfigured(): boolean {
  return ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM'].every(
    (name) => (process.env[name] ?? '') !== '',
  );
}

/**
 * Sends email over SMTP (Gmail with an App Password, or any SMTP server). SMTP isn't HTTP, so this
 * is the one place Core talks to a vendor without `fetch`. The connection is pooled and kept open,
 * so a send after the first doesn't pay for the TLS handshake. Every send has a deadline: past it
 * the caller is told it failed, though the server may still deliver it late.
 */
@Injectable()
export class Mailer implements OnModuleDestroy {
  private readonly logger = new Logger(Mailer.name);
  private transport?: Transporter;

  async send(email: Email, timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.connect().sendMail({ from: requireEnv('MAIL_FROM', FEATURE), ...email }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new MailError(`no answer from SMTP within ${timeoutMs} ms`, true)),
            timeoutMs,
          );
        }),
      ]);
    } catch (error) {
      const reason = smtpReason(error);
      this.logger.warn(`email not sent: ${reason}`);
      throw error instanceof MailError ? error : new MailError(reason);
    } finally {
      clearTimeout(timer);
    }
  }

  onModuleDestroy(): void {
    this.transport?.close();
  }

  private connect(): Transporter {
    if (!this.transport) {
      const port = Number(requireEnv('SMTP_PORT', FEATURE));
      this.transport = createTransport({
        pool: true,
        maxConnections: 2,
        host: requireEnv('SMTP_HOST', FEATURE),
        port,
        // 465 is TLS from the start; 587 (Gmail's usual) upgrades with STARTTLS, which is required.
        secure: port === 465,
        requireTLS: port !== 465,
        auth: { user: requireEnv('SMTP_USER', FEATURE), pass: requireEnv('SMTP_PASSWORD', FEATURE) },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
    }
    return this.transport;
  }
}
