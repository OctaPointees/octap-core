import { describe, expect, it, vi } from 'vitest';
import { NotFoundException, type CallHandler, type ExecutionContext } from '@nestjs/common';
import { firstValueFrom, lastValueFrom, of, throwError, toArray } from 'rxjs';
import { McpToolCallInterceptor } from '#api/rest/mcp-tool-call.interceptor.js';

const token = { organizationId: 'org', userId: 'u' };
const call = { tool: 'get_member', id: 'c' };

function setup(request: Record<string, unknown> = { mcpToken: token, mcpCall: call }, type = 'http') {
  const record = vi.fn(async () => undefined);
  const interceptor = new McpToolCallInterceptor({ record } as never);
  const context = {
    getType: () => type,
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({ statusCode: 200 }) }),
  } as unknown as ExecutionContext;
  const run = (handle: CallHandler['handle']) => interceptor.intercept(context, { handle });
  return { record, run };
}

describe('McpToolCallInterceptor', () => {
  it('passes through requests that are not HTTP or carry no MCP token', async () => {
    for (const { record, run } of [setup({}, 'rpc'), setup({}), setup({ mcpToken: token })]) {
      expect(await firstValueFrom(run(() => of('ok')))).toBe('ok');
      expect(record).not.toHaveBeenCalled();
    }
  });

  it('records a success once, on the first value of a stream', async () => {
    const { record, run } = setup();
    expect(await lastValueFrom(run(() => of(1, 2, 3)).pipe(toArray()))).toEqual([1, 2, 3]);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(token, call, 200);
  });

  it('records the status of an HTTP error, or 500 for anything else, and rethrows it', async () => {
    const { record, run } = setup();
    await expect(firstValueFrom(run(() => throwError(() => new NotFoundException())))).rejects.toThrow(
      NotFoundException,
    );
    expect(record).toHaveBeenLastCalledWith(token, call, 404);
    await expect(firstValueFrom(run(() => throwError(() => new Error('boom'))))).rejects.toThrow('boom');
    expect(record).toHaveBeenLastCalledWith(token, call, 500);
  });

  it("keeps the request's own error when its record fails", async () => {
    const { record, run } = setup();
    record.mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce('db down');
    await expect(firstValueFrom(run(() => throwError(() => new NotFoundException())))).rejects.toThrow(
      NotFoundException,
    );
    await expect(firstValueFrom(run(() => throwError(() => new Error('boom'))))).rejects.toThrow('boom');
  });

  it('fails a success whose record fails', async () => {
    const { record, run } = setup();
    record.mockRejectedValueOnce(new Error('db down'));
    await expect(firstValueFrom(run(() => of('ok')))).rejects.toThrow('db down');
  });
});
