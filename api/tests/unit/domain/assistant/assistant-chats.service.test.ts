import { describe, expect, it, vi } from 'vitest';
import type { ConsoleIdentity } from '@octap/contracts';
import {
  AssistantChatsService,
  decodeCursor,
  encodeCursor,
  parseDetails,
  parseTurnsInput,
} from '#domain/assistant/assistant-chats.service.js';
import type { AssistantChatsRepository } from '#infra/db/repositories/assistant-chats.repository.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CHAT = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
const NOW = 1_800_000_000_000;

const identity: ConsoleIdentity = {
  user: { id: 'user-1', email: 'dev@example.com', fullName: 'Dev', avatarUrl: null, systemRole: 'SYSTEM_USER' },
  organizations: [
    {
      organizationId: ORG,
      name: 'Coffee',
      slug: 'coffee',
      persona: 'BUSINESS_DEVELOPER',
      organizationType: null,
      representativeName: null,
    },
  ],
  expiresAt: new Date(NOW + 3_600_000).toISOString(),
};

const row = {
  chatId: CHAT.toLowerCase(),
  title: 'Top members',
  archived: false,
  createdAtMs: NOW - 10,
  updatedAtMs: NOW,
  turnCount: 2,
};

function setup() {
  const repository = {
    page: vi.fn(async () => ({ rows: [row], next: { updatedAtMs: NOW, chatId: row.chatId } })),
    get: vi.fn(async () => ({ ...row, turns: [{ role: 'user', text: 'Hi' }] })),
    saveDetails: vi.fn(async (): Promise<typeof row | 'full'> => row),
    spliceTurns: vi.fn(async (): Promise<typeof row | 'missing' | 'gap' | 'too_many' | 'too_large'> => row),
    remove: vi.fn(async () => true),
  };
  const service = new AssistantChatsService(repository as unknown as AssistantChatsRepository);
  return { service, repository };
}

describe('AssistantChatsService', () => {
  it("reads and writes only the caller's chats, in an organization they belong to", async () => {
    const { service, repository } = setup();
    const owner = { organizationId: ORG, userId: 'user-1' };
    const page = await service.list(identity, ORG, {});
    expect(page.items).toEqual([
      { id: row.chatId, title: 'Top members', archived: false, createdAt: NOW - 10, updatedAt: NOW, turnCount: 2 },
    ]);
    expect(decodeCursor(page.nextCursor!)).toEqual({ updatedAtMs: NOW, chatId: row.chatId });
    expect(repository.page).toHaveBeenCalledWith(owner, 100, undefined);

    await expect(service.get(identity, ORG, CHAT)).resolves.toMatchObject({ turns: [{ role: 'user', text: 'Hi' }] });
    expect(repository.get).toHaveBeenCalledWith(owner, row.chatId);
    await expect(service.remove(identity, ORG, CHAT)).resolves.toEqual({ id: row.chatId, deleted: true });
    expect(repository.remove).toHaveBeenCalledWith(owner, row.chatId);

    await expect(service.list(identity, OTHER, {})).rejects.toMatchObject({ status: 403 });
    await expect(service.get(identity, ORG, 'not-a-uuid')).rejects.toMatchObject({ status: 400 });
    repository.get.mockResolvedValueOnce(undefined as never);
    await expect(service.get(identity, ORG, CHAT)).rejects.toMatchObject({ status: 404 });
  });

  it('pages with a cursor it made, and refuses any other', async () => {
    const { service, repository } = setup();
    const cursor = encodeCursor({ updatedAtMs: 5, chatId: row.chatId });
    await service.list(identity, ORG, { limit: '20', cursor });
    expect(repository.page).toHaveBeenLastCalledWith(expect.anything(), 20, { updatedAtMs: 5, chatId: row.chatId });
    for (const query of [{ limit: '0' }, { limit: '101' }, { cursor: 'nope' }, { cursor: 5 }, { archived: 'true' }])
      await expect(service.list(identity, ORG, query)).rejects.toMatchObject({ status: 400 });
    expect(decodeCursor(Buffer.from(`-1.${row.chatId}`).toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from(`5.${row.chatId}.x`).toString('base64url'))).toBeNull();
  });

  it("saves a chat's details, and refuses a new chat past the limit", async () => {
    const { service, repository } = setup();
    const body = { title: '  Top   members ', createdAt: NOW - 10, updatedAt: NOW };
    await expect(service.saveDetails(identity, ORG, CHAT, body, NOW)).resolves.toMatchObject({ id: row.chatId });
    expect(repository.saveDetails).toHaveBeenCalledWith(
      { organizationId: ORG, userId: 'user-1' },
      row.chatId,
      { title: 'Top members', archived: false, createdAtMs: NOW - 10, updatedAtMs: NOW },
      500,
    );
    repository.saveDetails.mockResolvedValueOnce('full');
    await expect(service.saveDetails(identity, ORG, CHAT, body, NOW)).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    [{ title: '', createdAt: 1, updatedAt: 1 }, 'title must be'],
    [{ title: 'x'.repeat(121), createdAt: 1, updatedAt: 1 }, 'title must be'],
    [{ title: 'x', createdAt: NOW + 3_600_000, updatedAt: NOW + 3_600_000 }, 'createdAt must be'],
    [{ title: 'x', createdAt: 5, updatedAt: 4 }, 'updatedAt must not be before'],
    [{ title: 'x', createdAt: 1, updatedAt: 1, archived: 'yes' }, 'archived must be'],
    [{ title: 'x', createdAt: 1, updatedAt: 1, turns: [] }, 'Unsupported fields: turns'],
  ])('refuses the details %j', (body, message) => {
    expect(() => parseDetails(body, NOW)).toThrow(message);
  });

  it("splices turns, keeping the console's own fields, and says why a splice was refused", async () => {
    const { service, repository } = setup();
    const turns = [
      { role: 'user', text: 'Hi', at: NOW },
      { role: 'assistant', text: 'Hello', tools: [{ name: 'find_member', failed: false }], confirmations: [] },
    ];
    await service.saveTurns(identity, ORG, CHAT, { from: 2, turns });
    expect(repository.spliceTurns).toHaveBeenCalledWith(expect.anything(), row.chatId, 2, turns, {
      maxTurns: 400,
      maxBytes: 1_000_000,
    });
    for (const [refusal, status] of [
      ['missing', 404],
      ['gap', 409],
      ['too_many', 400],
      ['too_large', 413],
    ] as const) {
      repository.spliceTurns.mockResolvedValueOnce(refusal);
      await expect(service.saveTurns(identity, ORG, CHAT, { from: 0, turns: [] })).rejects.toMatchObject({ status });
    }
  });

  it.each([
    [{ turns: [] }, 'from must be'],
    [{ from: -1, turns: [] }, 'from must be'],
    [{ from: 0, turns: 'x' }, 'turns must be'],
    [{ from: 0, turns: [null] }, 'turns[0] must be an object'],
    [{ from: 0, turns: [{ role: 'system', text: 'x' }] }, 'turns[0].role'],
    [{ from: 0, turns: [{ role: 'user', text: 5 }] }, 'turns[0].text'],
    [{ from: 0, turns: [{ role: 'user', text: 'x', tools: {} }] }, 'turns[0].tools must be a list'],
    [{ from: 0, turns: [{ role: 'user', text: 'x', at: -1 }] }, 'turns[0].at must be'],
    [{ from: 0, turns: [{ role: 'user', text: 'x', secret: 1 }] }, 'Unsupported fields in turns[0]: secret'],
  ])('refuses the turns %j', (body, message) => {
    expect(() => parseTurnsInput(body)).toThrow(message);
  });
});
