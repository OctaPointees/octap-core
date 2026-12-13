import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import {
  ASSISTANT_CHAT_MAX_BYTES,
  ASSISTANT_CHAT_MAX_CHATS,
  ASSISTANT_CHAT_MAX_TITLE_CHARS,
  ASSISTANT_CHAT_MAX_TURNS,
  ASSISTANT_CHAT_PAGE_SIZE,
  type AssistantChat,
  type AssistantChatDeleted,
  type AssistantChatPage,
  type AssistantChatSummary,
  type AssistantChatTurn,
  type ConsoleIdentity,
} from '@octap/contracts';
import {
  AssistantChatsRepository,
  type ChatCursor,
  type ChatDetails,
  type ChatOwner,
} from '#infra/db/repositories/assistant-chats.repository.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How far ahead of Core's clock a console time may be. */
const CLOCK_SKEW_MS = 5 * 60_000;

interface SummaryRow extends ChatDetails {
  chatId: string;
  turnCount: number;
}

/**
 * The dashboard assistant's saved chats. Each is its user's own: every route reads and writes only the
 * caller's chats, in an organization they still belong to.
 */
@Injectable()
export class AssistantChatsService {
  constructor(private readonly chats: AssistantChatsRepository) {}

  async list(
    identity: ConsoleIdentity,
    organizationId: string,
    input: Record<string, unknown>,
  ): Promise<AssistantChatPage> {
    const owner = ownerOf(identity, organizationId);
    const { limit, cursor } = parseListInput(input);
    const { rows, next } = await this.chats.page(owner, limit, cursor);
    return { items: rows.map(toSummary), nextCursor: next ? encodeCursor(next) : null };
  }

  async get(identity: ConsoleIdentity, organizationId: string, chatId: string): Promise<AssistantChat> {
    const row = await this.chats.get(ownerOf(identity, organizationId), chatIdOf(chatId));
    if (!row) throw new NotFoundException('No such chat');
    return { ...toSummary(row), turns: row.turns as AssistantChatTurn[] };
  }

  async saveDetails(
    identity: ConsoleIdentity,
    organizationId: string,
    chatId: string,
    body: unknown,
    now = Date.now(),
  ): Promise<AssistantChatSummary> {
    const owner = ownerOf(identity, organizationId);
    const details = parseDetails(body, now);
    const saved = await this.chats.saveDetails(owner, chatIdOf(chatId), details, ASSISTANT_CHAT_MAX_CHATS);
    if (saved === 'full')
      throw new ConflictException(
        `You can keep ${ASSISTANT_CHAT_MAX_CHATS} chats in an organization; delete one to start another`,
      );
    return toSummary(saved);
  }

  async saveTurns(
    identity: ConsoleIdentity,
    organizationId: string,
    chatId: string,
    body: unknown,
  ): Promise<AssistantChatSummary> {
    const owner = ownerOf(identity, organizationId);
    const { from, turns } = parseTurnsInput(body);
    const saved = await this.chats.spliceTurns(owner, chatIdOf(chatId), from, turns, {
      maxTurns: ASSISTANT_CHAT_MAX_TURNS,
      maxBytes: ASSISTANT_CHAT_MAX_BYTES,
    });
    switch (saved) {
      case 'missing':
        throw new NotFoundException('No such chat; save its details first');
      case 'gap':
        throw new ConflictException('from is past the end of the chat; read the chat and send from its end');
      case 'too_many':
        throw new BadRequestException(`A chat may hold at most ${ASSISTANT_CHAT_MAX_TURNS} turns`);
      case 'too_large':
        throw new PayloadTooLargeException(
          `A chat's turns may take at most ${ASSISTANT_CHAT_MAX_BYTES} bytes; start a new chat to go on`,
        );
      default:
        return toSummary(saved);
    }
  }

  /** Deleting a chat that is already gone is not an error: the result is the same. */
  async remove(identity: ConsoleIdentity, organizationId: string, chatId: string): Promise<AssistantChatDeleted> {
    const id = chatIdOf(chatId);
    return { id, deleted: await this.chats.remove(ownerOf(identity, organizationId), id) };
  }
}

/** The caller, in an organization they belong to: a user who left it no longer reaches their chats. */
function ownerOf(identity: ConsoleIdentity, organizationId: string): ChatOwner {
  if (!identity.organizations.some((organization) => organization.organizationId === organizationId))
    throw new ForbiddenException('Organization access is required');
  return { organizationId, userId: identity.user.id };
}

function chatIdOf(chatId: string): string {
  if (!UUID.test(chatId)) throw new BadRequestException('chatId must be a UUID');
  return chatId.toLowerCase();
}

function toSummary(row: SummaryRow): AssistantChatSummary {
  return {
    id: row.chatId,
    title: row.title,
    archived: row.archived,
    createdAt: row.createdAtMs,
    updatedAt: row.updatedAtMs,
    turnCount: row.turnCount,
  };
}

function onlyKeys(input: Record<string, unknown>, keys: string[], what = 'fields'): void {
  const unknown = Object.keys(input).filter((key) => !keys.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported ${what}: ${unknown.join(', ')}`);
}

function parseListInput(input: Record<string, unknown>): { limit: number; cursor?: ChatCursor } {
  onlyKeys(input, ['limit', 'cursor'], 'query fields');
  const limit = input.limit === undefined ? ASSISTANT_CHAT_PAGE_SIZE : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > ASSISTANT_CHAT_PAGE_SIZE)
    throw new BadRequestException(`limit must be 1–${ASSISTANT_CHAT_PAGE_SIZE}`);
  if (input.cursor === undefined) return { limit };
  const cursor = typeof input.cursor === 'string' ? decodeCursor(input.cursor) : null;
  if (!cursor) throw new BadRequestException('Invalid cursor');
  return { limit, cursor };
}

export function encodeCursor(cursor: ChatCursor): string {
  return Buffer.from(`${cursor.updatedAtMs}.${cursor.chatId}`).toString('base64url');
}

export function decodeCursor(value: string): ChatCursor | null {
  const [time, chatId, extra] = Buffer.from(value, 'base64url').toString('utf8').split('.');
  const updatedAtMs = Number(time);
  if (extra !== undefined || !time || !Number.isSafeInteger(updatedAtMs) || updatedAtMs < 0) return null;
  if (!chatId || !UUID.test(chatId)) return null;
  return { updatedAtMs, chatId: chatId.toLowerCase() };
}

function readTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!title || title.length > ASSISTANT_CHAT_MAX_TITLE_CHARS)
    throw new BadRequestException(`title must be 1–${ASSISTANT_CHAT_MAX_TITLE_CHARS} characters`);
  return title;
}

function readTime(value: unknown, field: string, now: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > now + CLOCK_SKEW_MS)
    throw new BadRequestException(`${field} must be a time in epoch ms, not in the future`);
  return value;
}

export function parseDetails(body: unknown, now: number): ChatDetails {
  const input = (body ?? {}) as Record<string, unknown>;
  onlyKeys(input, ['title', 'archived', 'createdAt', 'updatedAt']);
  const createdAtMs = readTime(input.createdAt, 'createdAt', now);
  const updatedAtMs = readTime(input.updatedAt, 'updatedAt', now);
  if (updatedAtMs < createdAtMs) throw new BadRequestException('updatedAt must not be before createdAt');
  if (input.archived !== undefined && typeof input.archived !== 'boolean')
    throw new BadRequestException('archived must be true or false');
  return { title: readTitle(input.title), archived: input.archived === true, createdAtMs, updatedAtMs };
}

export function parseTurnsInput(body: unknown): { from: number; turns: AssistantChatTurn[] } {
  const input = (body ?? {}) as Record<string, unknown>;
  onlyKeys(input, ['from', 'turns']);
  const from = input.from;
  if (typeof from !== 'number' || !Number.isInteger(from) || from < 0 || from > ASSISTANT_CHAT_MAX_TURNS)
    throw new BadRequestException(`from must be a turn index, 0–${ASSISTANT_CHAT_MAX_TURNS}`);
  if (!Array.isArray(input.turns) || input.turns.length > ASSISTANT_CHAT_MAX_TURNS)
    throw new BadRequestException(`turns must be a list of at most ${ASSISTANT_CHAT_MAX_TURNS} turns`);
  return { from, turns: input.turns.map(readTurn) };
}

const TIMES = ['at', 'startedAt', 'durationMs'] as const;
const LISTS = ['tools', 'confirmations'] as const;

/** One console turn, checked for shape; its own fields are kept as sent. */
function readTurn(turn: unknown, index: number): AssistantChatTurn {
  const where = `turns[${index}]`;
  if (turn === null || typeof turn !== 'object' || Array.isArray(turn))
    throw new BadRequestException(`${where} must be an object`);
  const fields = turn as Record<string, unknown>;
  onlyKeys(fields, ['role', 'text', ...LISTS, ...TIMES], `fields in ${where}`);
  if (fields.role !== 'user' && fields.role !== 'assistant')
    throw new BadRequestException(`${where}.role must be user or assistant`);
  if (typeof fields.text !== 'string') throw new BadRequestException(`${where}.text must be a string`);
  for (const name of LISTS)
    if (fields[name] !== undefined && !Array.isArray(fields[name]))
      throw new BadRequestException(`${where}.${name} must be a list`);
  for (const name of TIMES) {
    const time = fields[name];
    if (time !== undefined && (typeof time !== 'number' || !Number.isFinite(time) || time < 0))
      throw new BadRequestException(`${where}.${name} must be a number of ms`);
  }
  return fields as unknown as AssistantChatTurn;
}
