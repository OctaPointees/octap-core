import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { PUBLIC_HEALTH_CACHE_MS } from '#observability/health.service.js';
import { createTestApp } from './support/app.js';

// OCT-338: the shared client outlives a Redis restart. This file runs its own Redis on a fixed host
// port, so a new container after the outage is reachable at the same address, then boots the real
// AppModule against it.

/** A free port on this machine, so the restarted Redis can take the same one. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, () => {
      const address = server.address();
      server.close(() =>
        typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port')),
      );
    });
  });
}

function startRedis(port: number) {
  return new GenericContainer('redis:7-alpine')
    .withExposedPorts({ container: 6379, host: port })
    .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
    .start();
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`still not true after ${timeoutMs} ms`);
}

describe('the shared Redis client across a Redis restart (OCT-338)', () => {
  let port: number;
  let redisContainer: StartedTestContainer | undefined;
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let redis: Redis;
  const previousUrl = process.env.REDIS_URL;

  beforeAll(async () => {
    port = await freePort();
    redisContainer = await startRedis(port);
    process.env.REDIS_URL = `redis://127.0.0.1:${port}`;
    ctx = await createTestApp();
    redis = ctx.app.get<Redis>(REDIS_CLIENT);
    await waitFor(async () => (await redis.ping()) === 'PONG', 10_000);
  }, 120_000);

  afterAll(async () => {
    process.env.REDIS_URL = previousUrl;
    await ctx?.close();
    await redisContainer?.stop();
  });

  it('fails fast while Redis is down, reports 503, and serves again once Redis is back', async () => {
    await ctx.http().get('/health').expect(200);

    await redisContainer!.stop();
    redisContainer = undefined;
    await waitFor(async () => redis.status !== 'ready', 10_000);

    // A command needing Redis is refused at once, not queued until Redis returns.
    const started = Date.now();
    await expect(redis.set('oct-338', '1')).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);

    // /health turns 503 once its short cache expires, and answers within its probe timeout.
    await new Promise((resolve) => setTimeout(resolve, PUBLIC_HEALTH_CACHE_MS));
    const healthStarted = Date.now();
    const down = await ctx.http().get('/health');
    expect(down.status).toBe(503);
    expect(down.body.checks.redis.status).toBe('down');
    expect(Date.now() - healthStarted).toBeLessThan(5_000);

    // Stay down longer than the old bounded retries (5 attempts, about 3 s) ever waited.
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    redisContainer = await startRedis(port);

    // The same client, never recreated, reconnects on its own and serves commands again.
    await waitFor(async () => (await redis.ping()) === 'PONG', 20_000);
    expect(ctx.app.get<Redis>(REDIS_CLIENT)).toBe(redis);
    await redis.set('oct-338', 'back');
    expect(await redis.get('oct-338')).toBe('back');

    await new Promise((resolve) => setTimeout(resolve, PUBLIC_HEALTH_CACHE_MS));
    await ctx.http().get('/health').expect(200);
  }, 120_000);
});
