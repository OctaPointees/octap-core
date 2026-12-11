import { normalizeSuiAddress } from '@mysten/sui/utils';
import type { Redis } from 'ioredis';

/**
 * "Core has a transaction waiting for this customer at this store" (T5): set when Core sponsors a
 * POS redemption, a voucher claim or a voucher use, for as long as that transaction waits. The
 * signing frame counts a refusal against a store only while one is waiting for the same customer,
 * so nobody can run up another store's count with made-up transactions.
 */
export const waitingKey = (organizationId: string, address: string) =>
  `signer:waiting:${organizationId}:${normalizeSuiAddress(address)}`;

export async function markWaiting(redis: Redis, organizationId: string, address: string, ttlSeconds: number) {
  await redis.set(waitingKey(organizationId, address), '1', 'EX', ttlSeconds);
}
