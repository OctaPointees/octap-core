import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { HttpException, HttpStatus, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import {
  ONE_TIME_CODE_MAX_ATTEMPTS,
  ONE_TIME_CODE_RESEND_MS,
  ONE_TIME_CODE_TTL_MS,
  ONE_TIME_CODES_PER_HOUR,
  type OneTimeCodeChannel,
  type OneTimeCodePurpose,
} from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { requireEnv } from '#infra/clients/require-env.js';
import { Mailer, MailError, mailConfigured } from '#infra/clients/mail/mailer.js';
import { OneTimeCodesRepository } from '#infra/db/repositories/one-time-codes.repository.js';
import { renderOtpMessage, requireOtpChannel, type OtpMessage } from '#domain/messages/otp-messages.js';

/**
 * How codes reach people. `mock`: kept as test messages, never sent. `smtp`: email codes are
 * emailed, and off mainnet a copy is kept as a test message too; SMS codes are still kept as test
 * messages, except on mainnet, where they are refused.
 */
export type OneTimeCodeDelivery = 'mock' | 'smtp' | 'off';

/** Codes one IP address can ask for in an hour, across destinations. */
const CODES_PER_IP_PER_HOUR = 20;
/** Codes one requester (a customer, a System Admin) can ask for in an hour, across destinations. */
const CODES_PER_REQUESTER_PER_HOUR = 10;
const HOUR_SECONDS = 3600;
/** How long an email code may take to send. Past it the person is told to try again. */
const EMAIL_TIMEOUT_MS = 10_000;

export interface CodeTarget {
  channel: OneTimeCodeChannel;
  /** Already normalized (`normalizeDestination`). */
  destination: string;
  purpose: OneTimeCodePurpose;
  /**
   * What the code is for beyond its purpose (a console code: the organization), bound into its hash
   * only: a code asked for one scope never checks out for another. Not stored; a new code for the
   * same destination and purpose still replaces the last one, whatever its scope.
   */
  scope?: string;
}

/** Who asked, for the limits across destinations. */
export interface CodeRequester {
  /** A customer's or a console user's id. */
  id?: string;
  ip?: string;
}

export interface IssuedCode {
  id: string;
  expiresAt: Date;
  /** When another code can be sent to this destination for this purpose. */
  resendAfter: Date;
}

/** `OTP_DELIVERY` once it and `OTP_CODE_KEY` are set (`smtp` also needs SMTP); otherwise codes are off. */
export function oneTimeCodeDelivery(): OneTimeCodeDelivery {
  if (!process.env.OTP_CODE_KEY) return 'off';
  if (process.env.OTP_DELIVERY === 'mock') return 'mock';
  return process.env.OTP_DELIVERY === 'smtp' && mailConfigured() ? 'smtp' : 'off';
}

/**
 * One-time codes (OCT-423), for any channel and purpose: issue a 6-digit code and check it. Only an
 * HMAC of the code is stored (`OTP_CODE_KEY`). A code works 5 minutes, once, and takes 5 wrong
 * tries; a newer code for the same destination and purpose replaces it. One destination gets a code
 * at most every 60 seconds and 5 an hour; one IP 20 an hour and one requester 10. When Redis can't
 * count, no code is sent. Delivery is `OTP_DELIVERY`: `mock` keeps the message as a test message;
 * `smtp` emails an email code within the request (off mainnet, keeping a copy as a test message, so
 * the internal OTP site shows every code; decided by Khánh, 2026-12-20), and when that fails or takes over 10 seconds,
 * the code is dropped and the limits it took are given back, so the person can ask again at once.
 * Unset, issuing answers 503.
 */
@Injectable()
export class OneTimeCodesService {
  private readonly logger = new Logger(OneTimeCodesService.name);

  constructor(
    private readonly codes: OneTimeCodesRepository,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly mailer: Mailer,
  ) {}

  /**
   * Sends a new code for `target`, in the words of `message` (`domain/messages`): one template per
   * flow, in the reader's language. Throws when the template isn't written for the target's channel.
   */
  async issue(
    target: CodeTarget,
    message: OtpMessage,
    requester: CodeRequester = {},
    now = new Date(),
  ): Promise<IssuedCode> {
    const delivery = oneTimeCodeDelivery();
    if (delivery === 'off')
      throw new ServiceUnavailableException('One-time codes are not set up here (OTP_DELIVERY, OTP_CODE_KEY)');
    const emailed = delivery === 'smtp' && target.channel === 'EMAIL';
    const mainnet = process.env.SUI_NETWORK === 'mainnet';
    if (delivery === 'smtp' && target.channel === 'SMS' && mainnet)
      throw new ServiceUnavailableException('Codes by SMS are not set up here');
    const key = codeKey();
    // A template that doesn't fit the channel fails before any limit is spent.
    requireOtpChannel(message.template, target.channel);
    const taken = await this.limit(target, requester);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const rendered = renderOtpMessage(target.channel, message, code, now);
    const body = rendered.text;
    const stored = { channel: target.channel, destination: target.destination, purpose: target.purpose };
    const row = await this.codes.issue(
      { ...stored, codeHash: hashCode(key, target, code), expiresAt: new Date(now.getTime() + ONE_TIME_CODE_TTL_MS) },
      now,
      // A real email's code is kept in plain only off mainnet, for the internal OTP site.
      emailed ? (mainnet ? null : { body, code, emailed: true }) : { body, code },
    );
    if (emailed) {
      try {
        await this.mailer.send(
          {
            to: target.destination,
            subject: rendered.email!.subject,
            text: body,
            html: rendered.email!.html,
            inlineImages: rendered.email!.inlineImages,
          },
          EMAIL_TIMEOUT_MS,
        );
      } catch (error) {
        // Only the resend wait is given back. The hourly counts stay taken, so a failing mail server
        // can't be asked again and again (the shared mailbox has a daily quota).
        await this.release({ cooldown: taken.cooldown, counters: [] });
        // No answer in time: the server may still deliver it, so the code is kept and works if it arrives.
        if (error instanceof MailError && error.timedOut)
          throw new ServiceUnavailableException(
            'The email is slow to send. If it arrives within 5 minutes, use that code; otherwise ask for a new one.',
          );
        await this.codes.discard(row.id).catch(() => undefined);
        throw new ServiceUnavailableException('The code could not be sent. Try again.');
      }
    }
    return {
      id: row.id,
      expiresAt: row.expiresAt,
      resendAfter: new Date(now.getTime() + ONE_TIME_CODE_RESEND_MS),
    };
  }

  /**
   * Whether `code` is the open code for this target. Right: it is used, and can't be used again.
   * Wrong: one more wrong try. No open code (expired, used, replaced, locked, or none sent): `false`
   * too, so a caller can't tell which.
   */
  async verify(target: CodeTarget, code: unknown, now = new Date()): Promise<boolean> {
    if (oneTimeCodeDelivery() === 'off')
      throw new ServiceUnavailableException('One-time codes are not set up here (OTP_DELIVERY, OTP_CODE_KEY)');
    if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) return false;
    const key = codeKey();
    const expected = Buffer.from(hashCode(key, target, code.trim()), 'hex');
    const outcome = await this.codes.verify(target, now, ONE_TIME_CODE_MAX_ATTEMPTS, (stored) => {
      const actual = Buffer.from(stored, 'hex');
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    });
    return outcome === 'USED';
  }

  /**
   * The hourly limits per IP and requester first, then the destination's resend wait and hourly limit.
   * In that order, a request refused for its IP or requester spends nothing of the destination's, so
   * a blocked caller can't keep someone's number from getting codes.
   */
  private async limit(target: CodeTarget, requester: CodeRequester): Promise<TakenLimits> {
    const destination = `${target.channel}:${target.destination}`;
    const taken: TakenLimits = { counters: [] };
    try {
      if (requester.ip) await this.count(`otp:hour:ip:${requester.ip}`, CODES_PER_IP_PER_HOUR, taken);
      if (requester.id) await this.count(`otp:hour:requester:${requester.id}`, CODES_PER_REQUESTER_PER_HOUR, taken);
      const cooldown = `otp:cooldown:${destination}:${target.purpose}`;
      const set = await this.redis.set(cooldown, '1', 'PX', ONE_TIME_CODE_RESEND_MS, 'NX');
      if (set === null) {
        const left = Math.max(1, Math.ceil((await this.redis.pttl(cooldown)) / 1000));
        throw tooMany(`Wait ${left} seconds before asking for another code.`);
      }
      taken.cooldown = cooldown;
      await this.count(`otp:hour:destination:${destination}`, ONE_TIME_CODES_PER_HOUR, taken);
      return taken;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`code limits unavailable: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException('Codes cannot be sent right now. Try again in a moment.');
    }
  }

  /** One more code against an hourly counter; refused past `max`. */
  private async count(counter: string, max: number, taken: TakenLimits): Promise<void> {
    const count = await this.redis.incr(counter);
    taken.counters.push(counter);
    if (count === 1) await this.redis.expire(counter, HOUR_SECONDS);
    if (count > max) throw tooMany('Too many codes asked for in the last hour. Try again later.');
  }

  /** Gives back what a code that was never sent took: the resend wait and one of each count. */
  private async release(taken: TakenLimits): Promise<void> {
    try {
      if (taken.cooldown) await this.redis.del(taken.cooldown);
      for (const counter of taken.counters) await this.redis.decr(counter);
    } catch (error) {
      this.logger.warn(`code limits not given back: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function codeKey(): Buffer {
  return Buffer.from(requireEnv('OTP_CODE_KEY', 'one-time codes'), 'base64');
}

/** The code bound to its target, so a code for one destination or purpose never matches another. */
function hashCode(key: Buffer, target: CodeTarget, code: string): string {
  return createHmac('sha256', key)
    .update(
      `${target.channel}\n${target.destination}\n${target.purpose}\n${code}` +
        (target.scope === undefined ? '' : `\n${target.scope}`),
    )
    .digest('hex');
}

/** The resend wait and the counters one code took, to give back if it can't be sent. */
interface TakenLimits {
  cooldown?: string;
  counters: string[];
}

const tooMany = (message: string) => new HttpException(message, HttpStatus.TOO_MANY_REQUESTS);
