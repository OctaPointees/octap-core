import type { EnokiClient } from '#infra/clients/enoki/enoki.client.js';

/** Shorter than this and the customer would be signed out almost as soon as they signed in. */
export const MIN_SESSION_KEY_LIFE_MS = 60 * 60 * 1000;

type CreateNonce = (params: {
  ephemeralPublicKey: string;
  additionalEpochs: number;
}) => ReturnType<EnokiClient['createZkLoginNonce']>;

/**
 * A customer's session key signs on the chain until its `maxEpoch`. The key sits in the store's own
 * page, so its life is the window in which that page could misuse it (`planning/2026-12-08_trust.md`
 * §9, option A): it ends with the current epoch, or with the next one when the current one ends
 * within the hour. Enoki's default is two more epochs, about two to three days.
 */
export async function shortLivedNonce(create: CreateNonce, ephemeralPublicKey: string, nowMs = Date.now()) {
  const nonce = await create({ ephemeralPublicKey, additionalEpochs: 0 });
  if (nonce.estimatedExpiration - nowMs >= MIN_SESSION_KEY_LIFE_MS) return nonce;
  return create({ ephemeralPublicKey, additionalEpochs: 1 });
}
