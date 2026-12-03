import { describe, expect, it, vi } from 'vitest';
import { NotFoundException, type CallHandler, type ExecutionContext } from '@nestjs/common';
import { firstValueFrom, lastValueFrom, of, throwError, toArray } from 'rxjs';
import { McpToolCallInterceptor, writeOf } from '#api/rest/mcp-tool-call.interceptor.js';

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
    expect(record).toHaveBeenCalledWith(token, call, 200, undefined, 0);
  });

  it('records the status of an HTTP error, or 500 for anything else, and rethrows it', async () => {
    const { record, run } = setup();
    await expect(firstValueFrom(run(() => throwError(() => new NotFoundException())))).rejects.toThrow(
      NotFoundException,
    );
    expect(record).toHaveBeenLastCalledWith(token, call, 404, undefined, 0);
    await expect(firstValueFrom(run(() => throwError(() => new Error('boom'))))).rejects.toThrow('boom');
    expect(record).toHaveBeenLastCalledWith(token, call, 500, undefined, 0);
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

  it("records a confirmed write's fields, on success and on failure", async () => {
    const mcpWrite = { target: { type: 'voucher', param: 'id' }, confirmationId: 'conf' };
    const { record, run } = setup({ mcpToken: token, mcpCall: call, mcpWrite, params: { id: 'v1' }, body: {} });
    const write = { targetType: 'voucher', targetId: 'v1', confirmationId: 'conf', idempotencyKey: null };
    await firstValueFrom(run(() => of({ id: 'v1' })));
    expect(record).toHaveBeenLastCalledWith(token, call, 200, write, 0);
    await expect(firstValueFrom(run(() => throwError(() => new NotFoundException())))).rejects.toThrow();
    expect(record).toHaveBeenLastCalledWith(token, call, 404, write, 0);
  });
});

describe('writeOf', () => {
  const confirmed = (target: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
    ({ mcpWrite: { target, confirmationId: 'conf' }, ...rest }) as never;

  it('is undefined for a request that is not a confirmed write', () => {
    expect(writeOf({ headers: {} } as never, { id: 'x' })).toBeUndefined();
  });

  it("takes the target id from the route's parameter", () => {
    expect(writeOf(confirmed({ type: 'campaign', param: 'campaignId' }, { params: { campaignId: 'c1' } }))).toEqual({
      targetType: 'campaign',
      targetId: 'c1',
      confirmationId: 'conf',
      idempotencyKey: null,
    });
    expect(writeOf(confirmed({ type: 'campaign', param: 'campaignId' }))?.targetId).toBeNull();
  });

  it("takes a created target's id from the answer, by its path, and null without one", () => {
    const target = { type: 'voucher_batch', resultId: 'batch.id' };
    expect(writeOf(confirmed(target), { batch: { id: 'b1' } })?.targetId).toBe('b1');
    expect(writeOf(confirmed(target), { batch: null })?.targetId).toBeNull();
    expect(writeOf(confirmed(target), { batch: { id: 7 } })?.targetId).toBeNull();
    expect(writeOf(confirmed(target))?.targetId).toBeNull();
    expect(writeOf(confirmed({ type: 'organization' }), { id: 'o' })?.targetId).toBeNull();
  });

  it("keeps the body's idempotency key when the route takes one", () => {
    const target = { type: 'voucher', param: 'id' };
    expect(writeOf(confirmed(target, { body: { idempotencyKey: 'k1' } }))?.idempotencyKey).toBe('k1');
    expect(writeOf(confirmed(target, { body: { idempotencyKey: '' } }))?.idempotencyKey).toBeNull();
    expect(writeOf(confirmed(target, { body: 'text' }))?.idempotencyKey).toBeNull();
  });
});
