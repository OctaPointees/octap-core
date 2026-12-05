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
import { OneTimeCodesRepository } from '#infra/db/repositories/one-time-codes.repository.js';

/** How codes reach people. Only `mock` so far: kept as test messages, never sent. */
export type OneTimeCodeDelivery = 'mock' | 'off';

/** Codes one IP address can ask for in an hour, across destinations. */
const CODES_PER_IP_PER_HOUR = 20;
/** Codes one requester (a customer, a System Admin) can ask for in an hour, across destinations. */
const CODES_PER_REQUESTER_PER_HOUR = 10;
const HOUR_SECONDS = 3600;

export interface CodeTarget {
  channel: OneTimeCodeChannel;
  /** Already normalized (`normalizeDestination`). */
  destination: string;
  purpose: OneTimeCodePurpose;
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

/** `mock` once `OTP_DELIVERY=mock` and `OTP_CODE_KEY` are both set; otherwise codes are off. */
export function oneTimeCodeDelivery(): OneTimeCodeDelivery {
  return process.env.OTP_DELIVERY === 'mock' && process.env.OTP_CODE_KEY ? 'mock' : 'off';
}

/**
 * One-time codes (OCT-423), for any channel and purpose: issue a 6-digit code and check it. Only an
 * HMAC of the code is stored (`OTP_CODE_KEY`). A code works 5 minutes, once, and takes 5 wrong
 * tries; a newer code for the same destination and purpose replaces it. One destination gets a code
 * at most every 60 seconds and 5 an hour; one IP 20 an hour and one requester 10. When Redis can't
 * count, no code is sent. Delivery is `OTP_DELIVERY`: `mock` keeps the message as a test message;
 * unset, issuing answers 503.
 */
@Injectable()
export class OneTimeCodesService {
  private readonly logger = new Logger(OneTimeCodesService.name);

  constructor(
    private readonly codes: OneTimeCodesRepository,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async issue(target: CodeTarget, requester: CodeRequester = {}, now = new Date()): Promise<IssuedCode> {
    const delivery = oneTimeCodeDelivery();
    if (delivery === 'off')
      throw new ServiceUnavailableException('One-time codes are not set up here (OTP_DELIVERY, OTP_CODE_KEY)');
    const key = codeKey();
    await this.limit(target, requester);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const row = await this.codes.issue(
      { ...target, codeHash: hashCode(key, target, code), expiresAt: new Date(now.getTime() + ONE_TIME_CODE_TTL_MS) },
      now,
      { body: messageBody(target.channel, code), code },
    );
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
  private async limit(target: CodeTarget, requester: CodeRequester): Promise<void> {
    const destination = `${target.channel}:${target.destination}`;
    try {
      if (requester.ip) await this.count(`otp:hour:ip:${requester.ip}`, CODES_PER_IP_PER_HOUR);
      if (requester.id) await this.count(`otp:hour:requester:${requester.id}`, CODES_PER_REQUESTER_PER_HOUR);
      const cooldown = `otp:cooldown:${destination}:${target.purpose}`;
      const set = await this.redis.set(cooldown, '1', 'PX', ONE_TIME_CODE_RESEND_MS, 'NX');
      if (set === null) {
        const left = Math.max(1, Math.ceil((await this.redis.pttl(cooldown)) / 1000));
        throw tooMany(`Wait ${left} seconds before asking for another code.`);
      }
      await this.count(`otp:hour:destination:${destination}`, ONE_TIME_CODES_PER_HOUR);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`code limits unavailable: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException('Codes cannot be sent right now. Try again in a moment.');
    }
  }

  /** One more code against an hourly counter; refused past `max`. */
  private async count(counter: string, max: number): Promise<void> {
    const count = await this.redis.incr(counter);
    if (count === 1) await this.redis.expire(counter, HOUR_SECONDS);
    if (count > max) throw tooMany('Too many codes asked for in the last hour. Try again later.');
  }
}

function codeKey(): Buffer {
  return Buffer.from(requireEnv('OTP_CODE_KEY', 'one-time codes'), 'base64');
}

/** The code bound to its target, so a code for one destination or purpose never matches another. */
function hashCode(key: Buffer, target: CodeTarget, code: string): string {
  return createHmac('sha256', key)
    .update(`${target.channel}\n${target.destination}\n${target.purpose}\n${code}`)
    .digest('hex');
}

function messageBody(channel: OneTimeCodeChannel, code: string): string {
  return channel === 'SMS'
    ? `OctaP: ${code} is your verification code. It expires in 5 minutes. Never share it.`
    : `Your OctaP verification code is ${code}. It expires in 5 minutes. If you didn't ask for it, ignore this email.`;
}

const tooMany = (message: string) => new HttpException(message, HttpStatus.TOO_MANY_REQUESTS);
