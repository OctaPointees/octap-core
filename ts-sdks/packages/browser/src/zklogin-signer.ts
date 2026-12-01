import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { fromBase64 } from '@mysten/sui/utils';
import { getZkLoginSignature, type ZkLoginSignatureInputs } from '@mysten/sui/zklogin';
import { OctapAuthError } from './errors.js';

/**
 * The zkLogin signer: the ephemeral key and the proof Core built for it. The private key stays on
 * this device: only its public half is ever sent, to open Core's sign-in page.
 */
export interface SignerState {
  secretKey: string;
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

/** Signs for the signed-in customer, refusing bytes that name a different sender. */
export async function signWithZkLogin(
  state: SignerState,
  suiAddress: string,
  transactionBytes: string,
): Promise<string> {
  let bytes: Uint8Array;
  let sender: string | null | undefined;
  try {
    bytes = fromBase64(transactionBytes);
    sender = Transaction.from(bytes).getData().sender;
  } catch {
    throw new OctapAuthError('invalid-claim', 'These transaction bytes cannot be read.');
  }
  if (sender !== suiAddress) {
    throw new OctapAuthError(
      'wrong-account',
      'This transaction belongs to a different account than the one signed in. Sign in with that account.',
    );
  }
  try {
    const { signature: userSignature } = await Ed25519Keypair.fromSecretKey(state.secretKey).signTransaction(bytes);
    return getZkLoginSignature({ inputs: state.proof, maxEpoch: state.maxEpoch, userSignature });
  } catch {
    throw new OctapAuthError('session-expired', 'The signing session cannot be used. Sign in again.');
  }
}
