import { signCustomerToken } from '#domain/identity/customer-token.js';

/** A Sui-flagged Ed25519 public key in base64, as `@octap/browser-sdk` sends it. */
export const EPHEMERAL_PUBLIC_KEY = `A${'B'.repeat(43)}`;

/** A customer token as Core's sign-in issues it, signed with the integration key (vitest.config.ts). */
export function customerToken(
  organizationId: string,
  claims: { endUserId?: string; memberId?: string; suiAddress?: string; expiresIn?: number } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  return signCustomerToken(Buffer.from(process.env.CUSTOMER_TOKEN_SIGNING_KEY!, 'base64'), {
    aud: organizationId,
    sub: claims.endUserId ?? '00000000-0000-4000-8000-00000000e0e0',
    mid: claims.memberId ?? '00000000-0000-4000-8000-00000000aaaa',
    adr: claims.suiAddress ?? '0xzklogin',
    iat: now,
    exp: now + (claims.expiresIn ?? 600),
  });
}
