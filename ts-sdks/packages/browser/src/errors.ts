export type OctapAuthErrorCode =
  /** The customer closed the sign-in window. */
  | 'sign-in-canceled'
  /** The browser blocked the sign-in window: call `signIn()` from a click handler. */
  | 'popup-blocked'
  /** The SDK ran outside a browser. */
  | 'provider-unavailable'
  /** No customer is signed in. */
  | 'not-signed-in'
  /** The signing session passed its `maxEpoch`, so the customer must sign in again. */
  | 'session-expired'
  /** The customer token expired, so the backend would refuse it. The customer must sign in again. */
  | 'token-expired'
  /** The transaction is for a different address than the signed-in customer's. */
  | 'wrong-account'
  /** The claim has nothing to sign, such as a free reward that is already AVAILABLE. */
  | 'invalid-claim'
  /** OctaP's signer refused: this transaction is not one OctaP prepared for this store. */
  | 'signing-refused'
  /**
   * The customer cancelled in OctaP's confirmation: nothing was signed, and nothing was spent. The
   * hold expires on its own; show the customer where they were, and let them try again.
   */
  | 'signing-declined'
  /**
   * The customer was asked in OctaP's confirmation and didn't answer in time (5 minutes). Nothing was
   * signed and nothing was spent; the confirmation is closed. Let them try again.
   */
  | 'signing-timed-out'
  /**
   * OctaP's signer could not load or answer. Check that this page's origin is one of the
   * organization's sign-in origins, and that your CSP allows framing OctaP's API (`frame-src`).
   */
  | 'signer-unavailable'
  /** Finalize may have reached the chain. Read the claim's state; do not sign again with a new key. */
  | 'outcome-unknown'
  /** The server answered with an error; see `status` and `body`. */
  | 'api-error'
  | 'network-error'
  | 'timeout'
  | 'aborted'
  /** The server answered successfully, with a body this SDK cannot use. */
  | 'invalid-response';

export class OctapAuthError extends Error {
  readonly code: OctapAuthErrorCode;
  readonly status?: number;
  readonly body?: unknown;

  constructor(code: OctapAuthErrorCode, message: string, details: { status?: number; body?: unknown } = {}) {
    super(message);
    this.name = 'OctapAuthError';
    this.code = code;
    this.status = details.status;
    this.body = details.body;
  }
}
