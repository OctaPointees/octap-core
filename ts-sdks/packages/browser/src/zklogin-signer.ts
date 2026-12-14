import { Transaction } from '@mysten/sui/transactions';
import { fromBase64 } from '@mysten/sui/utils';
import type { ZkLoginSignatureInputs } from '@mysten/sui/zklogin';
import { OctapAuthError } from './errors.js';

/**
 * The zkLogin signer: the session key's public half and the proof Core built for it. The key itself
 * lives in OctaP's signing frame, never in this page.
 */
export interface SignerState {
  /** The session key, in Sui's base64 form; the frame signs with the private half. */
  publicKey: string;
  maxEpoch: number;
  /** Core's estimate of when `maxEpoch` ends, in milliseconds since the epoch. */
  expiresAt: number;
  proof: ZkLoginSignatureInputs;
}

export function isZkProof(value: unknown): value is ZkLoginSignatureInputs {
  const proof = value as Partial<ZkLoginSignatureInputs> | null;
  return (
    typeof proof?.addressSeed === 'string' &&
    typeof proof.headerBase64 === 'string' &&
    typeof proof.issBase64Details?.value === 'string' &&
    Array.isArray(proof.proofPoints?.a) &&
    Array.isArray(proof.proofPoints.b) &&
    Array.isArray(proof.proofPoints.c)
  );
}

function decodePayload(token: string): unknown {
  const payload = token.split('.')[1];
  const bytes = Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** Seconds since the epoch at which a token stops being valid, or undefined if unreadable. */
export function tokenExpiry(token: string): number | undefined {
  try {
    const { exp } = decodePayload(token) as { exp?: unknown };
    return typeof exp === 'number' ? exp : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The signature a sandbox redemption is finalized with. A sandbox key's reservation (OCT-297) carries
 * no Sui transaction, only a marker, and Core settles a `sandbox_…` digest with any signature. Core
 * never accepts this one for a real digest: only a zkLogin signature over Core's own bytes spends points.
 */
export const SANDBOX_SIGNATURE = 'sandbox';

/**
 * The digest a sandbox reservation's placeholder bytes stand for (base64 of
 * `{"sandbox":true,"digest":"sandbox_…"}`), or null when they are anything else, as real Sui bytes are.
 */
export function sandboxPlaceholderDigest(transactionBytes: string): string | null {
  try {
    const marker = JSON.parse(new TextDecoder().decode(fromBase64(transactionBytes))) as {
      sandbox?: unknown;
      digest?: unknown;
    } | null;
    return marker?.sandbox === true && typeof marker.digest === 'string' && marker.digest.startsWith('sandbox_')
      ? marker.digest
      : null;
  } catch {
    return null;
  }
}

/** Refuses bytes that cannot be read, or that name a different sender than the signed-in customer. */
export function checkSender(transactionBytes: string, suiAddress: string): void {
  let sender: string | null | undefined;
  try {
    sender = Transaction.from(fromBase64(transactionBytes)).getData().sender;
  } catch {
    throw new OctapAuthError('invalid-claim', 'These transaction bytes cannot be read.');
  }
  if (sender !== suiAddress) {
    throw new OctapAuthError(
      'wrong-account',
      'This transaction belongs to a different account than the one signed in. Sign in with that account.',
    );
  }
}
