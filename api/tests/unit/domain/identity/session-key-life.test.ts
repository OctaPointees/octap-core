import { describe, expect, it, vi } from 'vitest';
import { MIN_SESSION_KEY_LIFE_MS, shortLivedNonce } from '#domain/identity/session-key-life.js';

const NOW = Date.parse('2026-12-09T08:00:00Z');
const HOUR = 60 * 60 * 1000;
const nonceEnding = (msFromNow: number, epochs: number) => ({
  nonce: `nonce-${epochs}`,
  randomness: 'r',
  epoch: 10,
  maxEpoch: 10 + epochs,
  estimatedExpiration: NOW + msFromNow,
});

describe('a customer session key lives as briefly as is usable', () => {
  it('ends with the current epoch when that is more than an hour away', async () => {
    const create = vi.fn(async ({ additionalEpochs }: { additionalEpochs?: number }) =>
      nonceEnding(5 * HOUR, additionalEpochs ?? 2),
    );
    const nonce = await shortLivedNonce(create, 'key', NOW);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith({ ephemeralPublicKey: 'key', additionalEpochs: 0 });
    expect(nonce.maxEpoch).toBe(10);
  });

  it('takes one more epoch when the current one ends within an hour, never Enoki’s default of two', async () => {
    const create = vi.fn(async ({ additionalEpochs }: { additionalEpochs?: number }) =>
      additionalEpochs === 0 ? nonceEnding(10 * 60 * 1000, 0) : nonceEnding(25 * HOUR, additionalEpochs ?? 2),
    );
    const nonce = await shortLivedNonce(create, 'key', NOW);
    expect(create).toHaveBeenLastCalledWith({ ephemeralPublicKey: 'key', additionalEpochs: 1 });
    expect(nonce).toMatchObject({ nonce: 'nonce-1', maxEpoch: 11 });
    expect(MIN_SESSION_KEY_LIFE_MS).toBe(HOUR);
  });
});
