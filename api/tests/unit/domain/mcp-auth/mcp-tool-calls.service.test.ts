import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { MCP_CALL_HEADER, MCP_TOOL_HEADER } from '@octap/contracts';
import { McpToolCallsService, outcomeOf } from '#domain/mcp-auth/mcp-tool-calls.service.js';
import { McpToolCallRetentionWorker } from '#domain/mcp-auth/mcp-tool-call-retention.worker.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';

const UUID = '6f1c2a5e-8f3b-4d2a-9c1e-2b7d4e5f6a7b';
const ORG = '11111111-1111-4111-8111-111111111111';

const row = (overrides: Record<string, unknown> = {}) => ({
  callId: UUID,
  occurredAt: new Date('2026-11-01T00:00:00Z'),
  userId: UUID,
  userLabel: 'Owner',
  clientId: 'mcpc_x',
  persona: 'BUSINESS_OWNER',
  tool: 'get_member',
  outcome: 'SUCCESS',
  httpStatus: 200,
  requestId: null,
  targetType: null,
  targetId: null,
  confirmationId: null,
  idempotencyKey: null,
  ...overrides,
});

function setup(page: unknown = { rows: [], nextCursor: null }) {
  const empty = { totals: { total: 0, success: 0, denied: 0, error: 0 }, days: [], tools: [], users: [] };
  const calls = { record: vi.fn(), page: vi.fn(async () => page), summary: vi.fn(async () => empty) };
  const organizations = {
    withOwnerAccess: vi.fn(async (_user: string, _org: string, run: (tx: unknown) => unknown) => run({})),
  };
  return {
    service: new McpToolCallsService(
      calls as never,
      organizations as never,
      { clientNameOf: () => 'Claude Code' } as never,
    ),
    calls,
    organizations,
  };
}

describe('outcomeOf', () => {
  it('maps statuses to outcomes', () => {
    expect(outcomeOf(200)).toBe('SUCCESS');
    expect(outcomeOf(401)).toBe('DENIED');
    expect(outcomeOf(403)).toBe('DENIED');
    expect(outcomeOf(404)).toBe('ERROR');
    expect(outcomeOf(500)).toBe('ERROR');
  });
});

describe('McpToolCallsService headers', () => {
  const { service } = setup();
  it('reads a named call and lowercases its id', () => {
    expect(service.namedCallOf({ [MCP_TOOL_HEADER]: 'get_member', [MCP_CALL_HEADER]: UUID.toUpperCase() })).toEqual({
      tool: 'get_member',
      id: UUID,
    });
  });
  it.each([
    {},
    { [MCP_TOOL_HEADER]: 'get_member' },
    { [MCP_TOOL_HEADER]: 'Get-Member', [MCP_CALL_HEADER]: UUID },
    { [MCP_TOOL_HEADER]: ['get_member'], [MCP_CALL_HEADER]: UUID },
    { [MCP_TOOL_HEADER]: 'get_member', [MCP_CALL_HEADER]: 'nope' },
  ])('refuses a missing or malformed call %#', (headers) => {
    expect(service.namedCallOf(headers)).toBeUndefined();
    expect(() => service.callOf(headers)).toThrow(BadRequestException);
  });
});

describe('McpToolCallsService.list', () => {
  it.each([
    [{ bogus: '1' }, 'Unsupported query fields'],
    [{ limit: '0' }, 'limit'],
    [{ limit: '101' }, 'limit'],
    [{ limit: 'x' }, 'limit'],
    [{ cursor: 'nope' }, 'Invalid cursor'],
    [{ cursor: 5 }, 'Invalid cursor'],
    [{ from: 'yesterday' }, 'from must be'],
    [{ to: 5 }, 'to must be'],
    [{ from: '2026-11-02T00:00:00Z', to: '2026-11-01T00:00:00Z' }, 'from must be before to'],
    [{ userId: 'nope' }, 'userId'],
    [{ tool: 'Bad Tool' }, 'tool'],
    [{ outcome: 'MAYBE' }, 'outcome'],
  ])('refuses %j', async (input, message) => {
    await expect(setup().service.list(UUID, ORG, input)).rejects.toThrow(message);
  });

  it('passes every filter to the repository and maps the rows', async () => {
    const { service, calls } = setup({
      rows: [row(), row({ targetType: 'VOUCHER', targetId: 'v1', outcome: 'ERROR', httpStatus: 404 })],
      nextCursor: UUID,
    });
    const page = await service.list(UUID, ORG, {
      limit: '10',
      cursor: UUID,
      from: '2026-11-01T00:00:00Z',
      to: '2026-11-02T00:00:00.123+07:00',
      userId: UUID,
      tool: 'get_member',
      outcome: 'ERROR',
    });
    expect(calls.page).toHaveBeenCalledWith(
      {},
      ORG,
      {
        from: new Date('2026-11-01T00:00:00Z'),
        to: new Date('2026-11-02T00:00:00.123+07:00'),
        userId: UUID,
        tool: 'get_member',
        outcome: 'ERROR',
      },
      10,
      UUID,
    );
    expect(page.nextCursor).toBe(UUID);
    expect(page.items[0]).toMatchObject({
      occurredAt: '2026-11-01T00:00:00.000Z',
      clientName: 'Claude Code',
      write: null,
    });
    expect(page.items[1].write).toEqual({
      targetType: 'VOUCHER',
      targetId: 'v1',
      confirmationId: null,
      idempotencyKey: null,
    });
  });

  it('uses the default limit and refuses an unknown cursor', async () => {
    const { service, calls } = setup(null);
    await expect(service.list(UUID, ORG, {})).rejects.toThrow('Invalid cursor');
    expect(calls.page).toHaveBeenCalledWith({}, ORG, {}, 50, undefined);
  });

  it('answers 403 to a non-owner and rethrows other failures', async () => {
    const { service, organizations } = setup();
    organizations.withOwnerAccess.mockRejectedValueOnce(new ConsoleAccessError('no'));
    await expect(service.list(UUID, ORG, {})).rejects.toThrow(ForbiddenException);
    organizations.withOwnerAccess.mockRejectedValueOnce(new Error('db down'));
    await expect(service.list(UUID, ORG, {})).rejects.toThrow('db down');
  });
});

describe('McpToolCallsService.summary (OCT-437)', () => {
  it('defaults to the last 30 days', async () => {
    const { service, calls } = setup();
    const before = Date.now();
    const summary = await service.summary(UUID, ORG, {});
    const [, , from, to] = calls.summary.mock.calls[0] as unknown as [unknown, string, Date, Date];
    expect(to.getTime()).toBeGreaterThanOrEqual(before);
    expect(to.getTime() - from.getTime()).toBe(30 * 86_400_000);
    expect(summary).toMatchObject({ from: from.toISOString(), to: to.toISOString(), days: [] });
  });

  it.each([
    [{ from: 'yesterday' }, 'from must be an ISO 8601'],
    [{ from: '2026-11-02T00:00:00Z', to: '2026-11-01T00:00:00Z' }, 'from must be before to'],
    [{ from: '2026-01-01T00:00:00Z', to: '2026-06-01T00:00:00Z' }, 'at most 92 days'],
    [{ limit: '5' }, 'Unsupported query fields: limit'],
  ])('refuses %j', async (input, message) => {
    await expect(setup().service.summary(UUID, ORG, input)).rejects.toThrow(message);
  });

  it('answers 403 to a non-owner', async () => {
    const { service, organizations } = setup();
    organizations.withOwnerAccess.mockRejectedValueOnce(new ConsoleAccessError('no'));
    await expect(service.summary(UUID, ORG, {})).rejects.toThrow(ForbiddenException);
  });

  it('passes any other error on', async () => {
    const { service, organizations } = setup();
    const boom = new Error('database down');
    organizations.withOwnerAccess.mockRejectedValueOnce(boom);
    await expect(service.summary(UUID, ORG, {})).rejects.toBe(boom);
  });
});

describe('McpToolCallRetentionWorker', () => {
  it('deletes in batches until a short one, from a year back', async () => {
    const deleteExpired = vi.fn().mockResolvedValueOnce(5000).mockResolvedValueOnce(3);
    const worker = new McpToolCallRetentionWorker({ deleteExpired } as never);
    const now = new Date('2026-11-29T00:00:00Z');
    expect(await worker.sweepOnce(now)).toBe(5003);
    expect(deleteExpired).toHaveBeenCalledTimes(2);
    expect(deleteExpired.mock.calls[0][0]).toEqual(new Date('2025-11-29T00:00:00Z'));
  });

  it('deletes nothing quietly, skips an overlapping sweep and survives a failure', async () => {
    let release!: (value: number) => void;
    const deleteExpired = vi
      .fn()
      .mockImplementationOnce(() => new Promise<number>((resolve) => (release = resolve)))
      .mockRejectedValueOnce('boom')
      .mockRejectedValueOnce(new Error('boom'));
    const worker = new McpToolCallRetentionWorker({ deleteExpired } as never);
    const first = worker.sweepOnce();
    expect(await worker.sweepOnce()).toBe(0);
    release(0);
    expect(await first).toBe(0);
    expect(await worker.sweepOnce()).toBe(0);
    expect(await worker.sweepOnce()).toBe(0);
  });

  it('sweeps at start, then on its timer until stopped', async () => {
    vi.useFakeTimers();
    try {
      const deleteExpired = vi.fn(async () => 0);
      const worker = new McpToolCallRetentionWorker({ deleteExpired } as never);
      worker.onModuleDestroy();
      worker.onModuleInit();
      expect(deleteExpired).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect(deleteExpired).toHaveBeenCalledTimes(2);
      worker.onModuleDestroy();
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect(deleteExpired).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
