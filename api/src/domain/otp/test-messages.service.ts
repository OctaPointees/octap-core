import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  OneTimeCodeChannel,
  OneTimeCodePurpose,
  SentTestCode,
  TestMessage,
  TestMessagePage,
  TestMessagesStatus,
  TestMessageStatus,
  VerifyTestCodeResult,
} from '@octap/contracts';
import { ONE_TIME_CODE_MAX_ATTEMPTS } from '@octap/contracts';
import {
  OneTimeCodesRepository,
  type OneTimeCodeRow,
  type TestMessageCursor,
  type TestMessageRow,
} from '#infra/db/repositories/one-time-codes.repository.js';
import { normalizeDestination, parseChannel } from './destination.js';
import { OneTimeCodesService, oneTimeCodeDelivery } from './one-time-codes.service.js';
import type { Locale } from '#domain/messages/locale.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

/**
 * The test-message page (OCT-423), for System Admins on dev and staging: the messages mock delivery
 * kept instead of sending, with their codes, and a `TEST` code to send and check, to try the flow
 * end to end. Everything but `status` is a 404 unless delivery is mock (or `smtp` off mainnet: SMS
 * codes, and a copy of each emailed code), so production shows nothing.
 * The controller lets only System Admins in.
 */
@Injectable()
export class TestMessagesService {
  constructor(
    private readonly codes: OneTimeCodesService,
    private readonly repository: OneTimeCodesRepository,
  ) {}

  status(): TestMessagesStatus {
    return { delivery: oneTimeCodeDelivery() };
  }

  async list(query: Record<string, unknown>, now = new Date()): Promise<TestMessagePage> {
    requireMock();
    const { channel, destination, limit, cursor } = parseListQuery(query);
    // One more than asked, to tell whether there's a next page.
    const rows = await this.repository.listTestMessages({ channel, destination }, cursor, limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => toTestMessage(row, now)),
      nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
    };
  }

  /** Sends a `TEST` code to a destination, under the same limits as any code. */
  async send(body: unknown, systemUserId: string, locale: Locale, ip?: string): Promise<SentTestCode> {
    requireMock();
    const { channel, destination } = parseTarget(body, ['channel', 'destination']);
    const issued = await this.codes.issue(
      { channel, destination, purpose: 'TEST' },
      { template: 'otp.test', locale },
      { id: systemUserId, ip },
    );
    return {
      id: issued.id,
      channel,
      destination,
      expiresAt: issued.expiresAt.toISOString(),
      resendAfter: issued.resendAfter.toISOString(),
    };
  }

  /** Checks a `TEST` code, as a sign-up form would: right once, then never again. */
  async verify(body: unknown): Promise<VerifyTestCodeResult> {
    requireMock();
    const { channel, destination, code } = parseTarget(body, ['channel', 'destination', 'code']);
    if (typeof code !== 'string') throw new BadRequestException('code is required');
    return { valid: await this.codes.verify({ channel, destination, purpose: 'TEST' }, code) };
  }
}

/** Mock delivery, or `smtp` off mainnet, which still keeps SMS codes as test messages. */
function requireMock() {
  const delivery = oneTimeCodeDelivery();
  if (delivery !== 'mock' && !(delivery === 'smtp' && process.env.SUI_NETWORK !== 'mainnet'))
    throw new NotFoundException('Test messages exist only with mock delivery');
}

function parseTarget(body: unknown, allowed: string[]) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('Body must be an object');
  const fields = body as Record<string, unknown>;
  const extra = Object.keys(fields).filter((key) => !allowed.includes(key));
  if (extra.length) throw new BadRequestException(`Unsupported fields: ${extra.join(', ')}`);
  const channel = parseChannel(fields.channel);
  return { channel, destination: normalizeDestination(channel, fields.destination), code: fields.code };
}

function parseListQuery(query: Record<string, unknown>) {
  const allowed = ['channel', 'destination', 'limit', 'cursor'];
  const extra = Object.keys(query).filter((key) => !allowed.includes(key));
  if (extra.length) throw new BadRequestException(`Unsupported query parameters: ${extra.join(', ')}`);
  const channel = query.channel === undefined ? undefined : parseChannel(query.channel);
  if (query.destination !== undefined && !channel)
    throw new BadRequestException('destination needs a channel, to read it as a phone number or an email address');
  const destination =
    query.destination === undefined || !channel ? undefined : normalizeDestination(channel, query.destination);
  let limit = DEFAULT_LIMIT;
  if (query.limit !== undefined) {
    limit = Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
      throw new BadRequestException(`limit must be an integer from 1 to ${MAX_LIMIT}`);
  }
  const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor);
  return { channel, destination, limit, cursor };
}

function toTestMessage(row: TestMessageRow, now: Date): TestMessage {
  const code = row.oneTimeCode;
  return {
    id: row.id,
    channel: code.channel as OneTimeCodeChannel,
    destination: code.destination,
    purpose: code.purpose as OneTimeCodePurpose,
    body: row.body,
    code: row.code,
    emailed: row.emailed,
    status: statusOf(code, now),
    attempts: code.attempts,
    createdAt: row.createdAt.toISOString(),
    expiresAt: code.expiresAt.toISOString(),
    usedAt: code.consumedAt?.toISOString() ?? null,
  };
}

function statusOf(code: OneTimeCodeRow, now: Date): TestMessageStatus {
  if (code.consumedAt) return 'USED';
  if (code.replacedAt) return 'REPLACED';
  if (code.attempts >= ONE_TIME_CODE_MAX_ATTEMPTS) return 'LOCKED';
  if (code.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  return 'WAITING';
}

function encodeCursor(cursor: TestMessageCursor): string {
  return Buffer.from(`${cursor.createdAt.toISOString()}|${cursor.id}`).toString('base64url');
}

function decodeCursor(raw: unknown): TestMessageCursor {
  if (typeof raw !== 'string') throw new BadRequestException('cursor is invalid');
  const [at, id] = Buffer.from(raw, 'base64url').toString().split('|');
  const createdAt = new Date(at ?? '');
  if (!id || !/^[0-9a-f-]{36}$/i.test(id) || Number.isNaN(createdAt.getTime()))
    throw new BadRequestException('cursor is invalid');
  return { createdAt, id };
}
