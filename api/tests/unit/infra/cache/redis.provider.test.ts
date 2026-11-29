import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { FactoryProvider } from '@nestjs/common';
import type { Redis, RedisOptions } from 'ioredis';
import {
  RedisLifecycle,
  logConnectionChanges,
  redisClientProvider,
  redisReconnectDelay,
} from '#infra/cache/redis.provider.js';
import { stub } from '../../../helpers/stub.js';

describe('redisClientProvider', () => {
  it('fails commands fast and keeps reconnecting with a capped backoff (OCT-338)', () => {
    // An unroutable port: the client starts connecting, and is torn down before it can retry.
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
    const client = (redisClientProvider as FactoryProvider<Redis>).useFactory() as Redis;
    try {
      const options = client.options as RedisOptions;
      expect(options.maxRetriesPerRequest).toBe(1);
      expect(options.enableOfflineQueue).toBe(false);
      expect(options.port).toBe(1);
      expect(options.retryStrategy).toBe(redisReconnectDelay);
      // The provider listens for errors itself, so a failed attempt never goes unhandled.
      expect(client.listenerCount('error')).toBeGreaterThan(0);
    } finally {
      client.disconnect();
    }
  });

  it('never gives up: 200 ms more per attempt, at most 5 s', () => {
    expect(redisReconnectDelay(1)).toBe(200);
    expect(redisReconnectDelay(5)).toBe(1000);
    expect(redisReconnectDelay(25)).toBe(5000);
    expect(redisReconnectDelay(10_000)).toBe(5000);
  });
});

describe('logConnectionChanges', () => {
  it('logs the loss and the recovery once each, whatever the number of attempts', () => {
    const client = new EventEmitter();
    const logger = { warn: vi.fn(), log: vi.fn() };
    logConnectionChanges(client as unknown as Redis, logger);

    client.emit('ready'); // the first connection is not a recovery
    client.emit('error', new Error('connect ECONNREFUSED'));
    for (let i = 0; i < 4; i++) {
      client.emit('reconnecting');
      client.emit('error', new Error('connect ECONNREFUSED'));
    }
    client.emit('ready');

    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn.mock.calls[0][0]).toContain('ECONNREFUSED');
    expect(logger.log).toHaveBeenCalledOnce();
    expect(logger.log.mock.calls[0][0]).toMatch(/^Reconnected after \d+ s\.$/);

    // A second outage is logged again.
    client.emit('reconnecting');
    client.emit('ready');
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.log).toHaveBeenCalledTimes(2);
  });
});

describe('RedisLifecycle', () => {
  it('disconnects the client on module destroy so app.close() can exit', () => {
    const disconnect = vi.fn();
    new RedisLifecycle(stub<Redis>({ disconnect })).onModuleDestroy();
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
