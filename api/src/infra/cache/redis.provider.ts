import { Inject, Injectable, Logger, type OnModuleDestroy, type Provider } from '@nestjs/common';
import { Redis } from 'ioredis';

export const REDIS_CLIENT = Symbol('REDIS_CLIENT');

/** The longest wait between two reconnect attempts. */
export const REDIS_MAX_RECONNECT_DELAY_MS = 5000;

/**
 * Wait before reconnect attempt `attempt`: 200 ms more each time, up to 5 s, and never giving up
 * (OCT-338). A Redis that restarts (staging's single node is rebooted for patching, about a
 * minute) is picked up again by the same client, without restarting the process. `app.close()`
 * still exits: `RedisLifecycle` disconnects, which stops the retries.
 */
export function redisReconnectDelay(attempt: number): number {
  return Math.min(attempt * 200, REDIS_MAX_RECONNECT_DELAY_MS);
}

export const redisClientProvider: Provider = {
  provide: REDIS_CLIENT,
  useFactory: () => {
    const client = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      // Fail fast rather than queueing commands while Redis is down: callers (rate limiting,
      // idempotency, caches) see the error at once and answer 503 or fail closed, never hang.
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: false,
      retryStrategy: redisReconnectDelay,
    });
    logConnectionChanges(client, new Logger('Redis'));
    return client;
  },
};

/**
 * One line when the connection is lost and one when it's back, not one per attempt: ioredis emits
 * `error` on every failed attempt, which this listener also keeps out of the console (without one,
 * ioredis prints each as an unhandled error event).
 */
export function logConnectionChanges(client: Redis, logger: Pick<Logger, 'warn' | 'log'>) {
  let lostAt: number | undefined;
  let lastError: string | undefined;
  client.on('error', (error: Error) => {
    lastError = error.message;
  });
  // `reconnecting`, not `close`: a disconnect() on shutdown closes without reconnecting.
  client.on('reconnecting', () => {
    if (lostAt !== undefined) return;
    lostAt = Date.now();
    logger.warn(`Connection lost${lastError ? ` (${lastError})` : ''}; reconnecting until it's back.`);
  });
  client.on('ready', () => {
    if (lostAt === undefined) return;
    logger.log(`Reconnected after ${Math.round((Date.now() - lostAt) / 1000)} s.`);
    lostAt = undefined;
    lastError = undefined;
  });
}

/**
 * A bare ioredis client has no Nest lifecycle hook of its own, so nothing ever called
 * `.disconnect()` on `app.close()` — the open socket kept the event loop alive forever (seen
 * live: CI's `check:bootstrap` hung for the full 6h job timeout). This is the hook that closes it,
 * and it also ends the reconnect attempts.
 */
@Injectable()
export class RedisLifecycle implements OnModuleDestroy {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  onModuleDestroy(): void {
    this.redis.disconnect();
  }
}
