import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { sendCsv } from '#api/rest/console-exports.controller.js';

const plan = {
  organizationId: 'o',
  dataset: 'transactions' as const,
  range: { from: new Date(), to: new Date() },
  filters: {},
  timeZone: 'UTC',
  rows: 2,
  filename: 'octap-transactions-2026-11-30.csv',
};

function response(slow: boolean) {
  const emitter = new EventEmitter();
  const written: string[] = [];
  const res = Object.assign(emitter, {
    status: vi.fn(),
    setHeader: vi.fn(),
    write: vi.fn((chunk: string) => {
      written.push(chunk);
      if (slow) setImmediate(() => emitter.emit('drain'));
      return !slow;
    }),
    end: vi.fn(),
    destroy: vi.fn(),
  });
  return { res, written };
}

async function* lines(count: number, failAfter?: number) {
  for (let i = 0; i < count; i++) {
    if (i === failAfter) throw new Error('page failed');
    yield `${'x'.repeat(40_000)}\r\n`;
  }
}

describe('sendCsv', () => {
  it('sends the headers, then the lines in chunks, waiting for a slow reader', async () => {
    const { res, written } = response(true);
    await sendCsv(res, plan, lines(3));
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', `attachment; filename="${plan.filename}"`);
    expect(res.setHeader).toHaveBeenCalledWith('X-Export-Rows', '2');
    expect(written.join('').length).toBe(3 * 40_002);
    expect(res.end).toHaveBeenCalled();
  });

  it('cuts the connection when a page fails, so a broken file never looks complete', async () => {
    const { res } = response(false);
    await sendCsv(res, plan, lines(3, 2));
    expect(res.destroy).toHaveBeenCalledWith(expect.any(Error));
    expect(res.end).not.toHaveBeenCalled();
  });
});
