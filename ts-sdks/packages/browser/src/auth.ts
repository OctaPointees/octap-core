import { getZkLoginSignature } from '@mysten/sui/zklogin';
import { CoreApi, normalizeBaseUrl, type RequestOptions } from './core-api.js';
import { OctapAuthError } from './errors.js';
import {
  createSessionStore,
  type OctapUser,
  type Persistence,
  type SessionStore,
  type StoredSession,
} from './session-store.js';
import { openSignInPopup, type SignInResult } from './sign-in-popup.js';
import { SignerFrame, type SignerReply } from './signer-frame.js';
import { checkSender, isZkProof, SANDBOX_SIGNATURE, sandboxPlaceholderDigest, tokenExpiry } from './zklogin-signer.js';

/** OctaP's API. Set `apiBaseUrl` only to reach another Core, such as one running locally. */
export const DEFAULT_API_BASE_URL = 'https://api.octap.biz';

export interface OctapAuthOptions {
  organizationId: string;
  /** Defaults to `https://api.octap.biz`. */
  apiBaseUrl?: string;
  /**
   * Where the customer, proof and customer token are kept until they expire or sign-out. `session`
   * (the default) survives a reload in this tab; `memory` does not. Any script running on your page
   * can read a `session` value, so an XSS flaw exposes the customer token until it expires. The
   * signing key is never here: it lives in OctaP's signing frame.
   */
  persistence?: Persistence;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface RenderOptions {
  /** Sign-in failures, including a customer closing the sign-in window. */
  onError?: (error: OctapAuthError) => void;
  /** The button's text. Defaults to "Sign in with Google". */
  label?: string;
  /** A class for the button, to style it like the rest of your page. */
  className?: string;
}

/** The merchant backend's claim result, as `@octap/sdk`'s `claimVoucher` returns it. */
export interface SignableClaim {
  status: string;
  digest?: string | null;
  transactionBytes?: string | null;
}

/** What `prepareVoucherUse` returned on the merchant's server. */
export interface SignableVoucherUse {
  digest?: string | null;
  transactionBytes?: string | null;
}

/**
 * The order the customer is paying for, as your store computes it: OctaP's confirmation shows it under
 * your store's name, apart from what OctaP itself says, and it is never signed. Whole amounts in the
 * currency's minor unit (for VND, đồng); `total` is what the customer pays, no more than `subtotal`.
 */
export interface OrderSummary {
  currency: string;
  subtotal: number;
  total: number;
}

export interface SignTransactionsOptions {
  /** Shown with the confirmation, which then reads as a checkout: "Confirm and pay". */
  order?: OrderSummary;
}

/** At most this many transactions are confirmed with one click. */
const MAX_SIGN_MANY = 5;

/** One voucher the chain marked used. */
export interface FinalizedVoucher {
  voucherOwnershipId: string;
  voucherId: string;
  serialCode: string;
  status: string;
  redeemedAt: string;
  voucherTitle: string;
  discountType?: string | null;
  discountValue?: string | null;
  blockchainDigest: string;
}

/** A use of several vouchers, signed once: every voucher of it, in `serialCode` order. */
export interface FinalizedVoucherUses {
  vouchers: FinalizedVoucher[];
  blockchainDigest: string;
  orderReference: string | null;
}

/** A use of one voucher: its fields at the top level too. */
export interface FinalizedVoucherUse extends FinalizedVoucher, FinalizedVoucherUses {}

export interface FinalizedClaim {
  transactionId: string;
  organizationEndUserId: string;
  pointsRedeemed: number;
  newBalance: number;
  status: string;
  blockchainDigest: string;
}

/** A code was sent by SMS to `phoneNumber`, as OctaP keeps it (`+84…`). */
export interface SentPhoneCode {
  phoneNumber: string;
  expiresAt: string;
  /** When `sendPhoneCode` can send another code to this number. */
  resendAfter: string;
}

/** The customer's verified number, after `confirmPhone`. */
export interface CustomerPhone {
  phoneNumber: string;
  phoneVerifiedAt: string;
}

export type AuthStateListener = (user: OctapUser | null) => void;

const DEFAULT_TIMEOUT_MS = 35_000;
/** Finalize waits for the chain's verdict, so it gets longer than an ordinary request. */
const FINALIZE_TIMEOUT_MS = 90_000;
const REDEEM_FINALIZE_PATH = '/v1/credits/redeem/finalize';
const VOUCHER_USE_FINALIZE_PATH = '/v1/rewards/vouchers/use/finalize';
/** Browsers run a longer `setTimeout` immediately. */
const MAX_TIMER_MS = 2_147_483_647;

function isSignInResult(value: unknown): value is SignInResult {
  const result = value as Partial<SignInResult> | null;
  return (
    typeof result?.customerToken === 'string' &&
    typeof result.user?.endUserId === 'string' &&
    typeof result.user.memberId === 'string' &&
    typeof result.user.suiAddress === 'string' &&
    isZkProof(result.signer?.proof) &&
    Number.isFinite(result.signer.maxEpoch) &&
    Number.isFinite(result.signer.expiresAt)
  );
}

/**
 * Customer sign-in and signing for one organization. Sign-in happens on OctaP's own page, in a
 * popup: Google's token never reaches this page or your backend. What comes back is the customer, a
 * proof for their signing key, and a customer token your backend checks with `@octap/sdk`'s
 * `verifyCustomer`. That token is valid for this organization only.
 *
 * The signing key lives in a hidden frame on OctaP's origin, not in this page, and signs only
 * transactions OctaP prepared for this organization. Allow it in your CSP: `frame-src` for the API.
 *
 * Your page's origin must be one of the organization's sign-in origins (console, Developer settings).
 */
export class OctapAuth {
  private readonly api: CoreApi;
  private readonly apiBaseUrl: string;
  private readonly store: SessionStore;
  private readonly organizationId: string;
  private readonly signer: SignerFrame;
  private readonly listeners = new Set<AuthStateListener>();
  private session: StoredSession | null;
  private button?: { element: HTMLElement; options: RenderOptions };
  private signingIn?: Promise<OctapUser>;
  /** Changes when the session ends, so a sign-in still running cannot bring it back. */
  private signInGeneration = 0;
  private expiryTimer?: number;

  constructor(options: OctapAuthOptions) {
    if (!options?.organizationId) throw new TypeError('OctapAuth needs an organizationId.');
    const fetchFn = options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    this.apiBaseUrl = normalizeBaseUrl(options.apiBaseUrl ?? DEFAULT_API_BASE_URL);
    this.api = new CoreApi(this.apiBaseUrl, fetchFn, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.organizationId = options.organizationId;
    this.signer = new SignerFrame(this.apiBaseUrl, options.organizationId);
    this.store = createSessionStore(options.persistence ?? 'session', {
      apiBaseUrl: this.apiBaseUrl,
      organizationId: options.organizationId,
    });
    this.session = this.store.load();
    if (this.session && Date.now() >= this.session.signer.expiresAt) {
      this.store.clear();
      this.session = null;
    }
    this.scheduleExpiry();
  }

  /** The signed-in customer, restored synchronously after a reload. Null once the session expires. */
  get currentUser(): OctapUser | null {
    return this.session && Date.now() < this.session.signer.expiresAt ? this.session.user : null;
  }

  /** Calls `listener` with the current customer soon after subscribing, then on every change. */
  onAuthStateChanged(listener: AuthStateListener): () => void {
    this.listeners.add(listener);
    queueMicrotask(() => {
      if (this.listeners.has(listener)) this.call(listener);
    });
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Opens OctaP's sign-in window and resolves with the customer once they have signed in. Call it
   * from a click handler: browsers block a window opened any other way. Signing in the first time
   * joins this organization's loyalty program. A call while a sign-in is open returns that sign-in.
   */
  signIn(options: { signal?: AbortSignal } = {}): Promise<OctapUser> {
    if (this.signingIn) return this.signingIn;
    const generation = this.signInGeneration;
    // The key is made in OctaP's frame; the window opens now, in the click, and loads once it is.
    const publicKey = this.signer.request('createKey').then((reply) => {
      if (!reply.ok || typeof reply.publicKey !== 'string') throw signerError(reply);
      return reply.publicKey;
    });
    const url = publicKey.then((key) => {
      const target = new URL(`${this.apiBaseUrl}/v1/identity/sign-in`);
      target.searchParams.set('organizationId', this.organizationId);
      target.searchParams.set('origin', typeof location === 'undefined' ? '' : location.origin);
      target.searchParams.set('ephemeralPublicKey', key);
      return target;
    });
    // Without a window to load it in, nothing waits for the URL.
    url.catch(() => undefined);

    const attempt = openSignInPopup(url, new URL(this.apiBaseUrl).origin, options.signal)
      .then(async (result) => {
        if (!isSignInResult(result)) {
          throw new OctapAuthError('invalid-response', 'OctaP returned an incomplete sign-in.', { body: result });
        }
        const key = await publicKey;
        const activated = await this.signer.request('activate', { publicKey: key, expiresAt: result.signer.expiresAt });
        if (!activated.ok) throw signerError(activated);
        if (generation !== this.signInGeneration) {
          throw new OctapAuthError('sign-in-canceled', 'The customer signed out while signing in.');
        }
        const previous = this.session?.signer.publicKey;
        const session: StoredSession = {
          user: { ...result.user },
          token: result.customerToken,
          signer: {
            publicKey: key,
            maxEpoch: result.signer.maxEpoch,
            expiresAt: result.signer.expiresAt,
            proof: result.signer.proof,
          },
        };
        this.session = session;
        this.store.save(session);
        if (previous && previous !== key) this.forgetKey(previous);
        this.scheduleExpiry();
        this.renderButton();
        this.notify();
        return session.user;
      })
      .catch((err: unknown) => {
        // A key made for a sign-in that did not finish is of no use to anyone.
        publicKey.then(
          (key) => this.forgetKey(key),
          () => undefined,
        );
        throw err;
      })
      .finally(() => {
        if (this.signingIn === attempt) this.signingIn = undefined;
      });
    this.signingIn = attempt;
    return attempt;
  }

  /**
   * Renders a button into `element` that calls `signIn()`, reporting failures through `onError`.
   * While a customer is signed in it renders nothing, and appears again once they sign out or expire.
   */
  renderSignInButton(element: HTMLElement, options: RenderOptions = {}): void {
    this.button = { element, options };
    this.renderButton();
  }

  /**
   * The customer token for your backend to check with `@octap/sdk`'s `verifyCustomer`. It lasts up
   * to an hour; once it has expired the customer is signed out, so the button returns.
   */
  async getIdToken(): Promise<string> {
    const { token } = this.requireSession();
    const expiry = tokenExpiry(token);
    if (expiry !== undefined && Date.now() >= expiry * 1000) {
      this.endSession();
      throw new OctapAuthError('token-expired', 'The sign-in expired. Sign in again.');
    }
    return token;
  }

  /**
   * Lower-level signing: returns the zkLogin signature over base64 transaction bytes. A sandbox
   * reservation (your server used an `octap_test_` key) has no transaction to sign: it answers
   * `'sandbox'` at once, without asking OctaP, so the sandbox runs your whole checkout.
   */
  async signTransaction(transactionBytes: string): Promise<string> {
    const session = this.requireSession();
    if (sandboxPlaceholderDigest(transactionBytes) !== null) return SANDBOX_SIGNATURE;
    checkSender(transactionBytes, session.user.suiAddress);
    const reply = await this.signer.request('sign', { publicKey: session.signer.publicKey, transactionBytes });
    if (!reply.ok) {
      if (reply.error === 'no-key') {
        if (this.session === session) this.endSession();
        throw new OctapAuthError('session-expired', 'The signing session cannot be used. Sign in again.');
      }
      throw signerError(reply);
    }
    if (typeof reply.signature !== 'string') throw signerError({ ok: false, error: 'invalid' });
    const { proof, maxEpoch } = session.signer;
    return getZkLoginSignature({ inputs: proof, maxEpoch, userSignature: reply.signature });
  }

  /**
   * Signs several transactions with one confirmation: OctaP shows the customer all of them in one box
   * (with `order`, as a checkout), and one Confirm signs them all; Cancel signs none. For a checkout
   * that spends points and uses a voucher: reserve both on your server, sign both here, then finalize
   * each (`finalizeVoucherUse` for the use, your server for the points). Each stays its own
   * transaction and settles on its own, so finalize each and handle each result.
   *
   * Returns the signatures in the order of `transactionBytes`. Up to 5 transactions, all different.
   * Needs OctaP's signing frame from Core's 2026-12 release; an older one fails with
   * `signer-unavailable`. Sandbox reservations answer `'sandbox'` for each, without asking OctaP.
   */
  async signTransactions(transactionBytes: string[], options: SignTransactionsOptions = {}): Promise<string[]> {
    const session = this.requireSession();
    if (
      transactionBytes.length < 1 ||
      transactionBytes.length > MAX_SIGN_MANY ||
      new Set(transactionBytes).size !== transactionBytes.length
    )
      throw new OctapAuthError('invalid-claim', `Sign 1 to ${MAX_SIGN_MANY} different transactions at once.`);
    const sandbox = transactionBytes.filter((bytes) => sandboxPlaceholderDigest(bytes) !== null).length;
    if (sandbox === transactionBytes.length) return transactionBytes.map(() => SANDBOX_SIGNATURE);
    if (sandbox > 0)
      throw new OctapAuthError('invalid-claim', 'Sandbox and live transactions cannot be signed together.');
    for (const bytes of transactionBytes) checkSender(bytes, session.user.suiAddress);
    const reply = await this.signer.request('signMany', {
      publicKey: session.signer.publicKey,
      transactionBytes,
      ...(options.order ? { order: options.order } : {}),
    });
    if (!reply.ok) {
      if (reply.error === 'no-key') {
        if (this.session === session) this.endSession();
        throw new OctapAuthError('session-expired', 'The signing session cannot be used. Sign in again.');
      }
      throw signerError(reply);
    }
    const signatures = reply.signatures;
    if (
      !Array.isArray(signatures) ||
      signatures.length !== transactionBytes.length ||
      !signatures.every((signature) => typeof signature === 'string')
    )
      throw signerError({ ok: false, error: 'invalid' });
    const { proof, maxEpoch } = session.signer;
    return (signatures as string[]).map((userSignature) =>
      getZkLoginSignature({ inputs: proof, maxEpoch, userSignature }),
    );
  }

  /**
   * Finalizes a voucher use already signed with `signTransactions`. Same results and errors as
   * `signAndFinalizeVoucherUse`: never retried automatically; on `outcome-unknown`, read the
   * vouchers from your backend.
   */
  async finalizeVoucherUse<T extends FinalizedVoucherUses = FinalizedVoucherUse>(
    use: SignableVoucherUse,
    signature: string,
    options: RequestOptions = {},
  ): Promise<T> {
    if (!use.digest || !use.transactionBytes) {
      throw new OctapAuthError('invalid-claim', 'Only a voucher use with transaction bytes can be finalized.');
    }
    if (sandboxPlaceholderDigest(use.transactionBytes) !== null)
      throw new OctapAuthError('invalid-claim', 'Vouchers cannot be used in the sandbox. Use a live key.');
    return this.postSigned<T>(VOUCHER_USE_FINALIZE_PATH, use.digest, signature, options);
  }

  /**
   * Signs a RESERVED claim and finalizes it. The voucher is not owned until this resolves.
   *
   * Never retried automatically. On `outcome-unknown` the transaction may have failed or may still
   * land, so read the claim from your backend, or retry the claim with the same idempotency key. Use
   * a new key only after the claim is CANCELLED.
   */
  async signAndFinalize(claim: SignableClaim, options: RequestOptions = {}): Promise<FinalizedClaim> {
    if (claim.status !== 'RESERVED' || !claim.digest || !claim.transactionBytes) {
      throw new OctapAuthError('invalid-claim', 'Only a RESERVED claim with transaction bytes can be signed.');
    }
    return this.submitSigned<FinalizedClaim>(REDEEM_FINALIZE_PATH, claim.digest, claim.transactionBytes, options);
  }

  /**
   * Signs the customer's use of a voucher, or of several at once, and finalizes it. Show the customer
   * what they are using first: this one signature is the only thing that can mark their vouchers used.
   * Never retried automatically; on `outcome-unknown`, read the vouchers from your backend. A use of
   * several vouchers answers `FinalizedVoucherUses`: pass it as the type argument.
   */
  async signAndFinalizeVoucherUse<T extends FinalizedVoucherUses = FinalizedVoucherUse>(
    use: SignableVoucherUse,
    options: RequestOptions = {},
  ): Promise<T> {
    if (!use.digest || !use.transactionBytes) {
      throw new OctapAuthError('invalid-claim', 'Only a voucher use with transaction bytes can be signed.');
    }
    return this.submitSigned<T>(VOUCHER_USE_FINALIZE_PATH, use.digest, use.transactionBytes, options);
  }

  private async submitSigned<T>(
    path: string,
    digest: string,
    transactionBytes: string,
    options: RequestOptions,
  ): Promise<T> {
    // A sandbox placeholder finalizes only the sandbox redemption it was made for. Sent anywhere else,
    // Core would refuse it, and the customer would be told the outcome is unknown.
    const placeholder = sandboxPlaceholderDigest(transactionBytes);
    if (placeholder !== null && path !== REDEEM_FINALIZE_PATH)
      throw new OctapAuthError('invalid-claim', 'Vouchers cannot be used in the sandbox. Use a live key.');
    if (placeholder !== null && placeholder !== digest)
      throw new OctapAuthError('invalid-claim', 'These sandbox bytes belong to another redemption.');
    const signature = await this.signTransaction(transactionBytes);
    return this.postSigned<T>(path, digest, signature, options);
  }

  private async postSigned<T>(path: string, digest: string, signature: string, options: RequestOptions): Promise<T> {
    try {
      return await this.api.post<T>(
        path,
        { digest, signature },
        { ...options, timeoutMs: options.timeoutMs ?? FINALIZE_TIMEOUT_MS },
      );
    } catch (err: unknown) {
      // Core answers 400 for a bad signature and for an Enoki failure after sending alike, and 404 for
      // a repeat of a finalize that already succeeded. Only a rate limit proves nothing was attempted.
      throw err instanceof OctapAuthError && err.status === 429
        ? err
        : new OctapAuthError(
            'outcome-unknown',
            'The result of this transaction is not known yet. Check the claim before trying again.',
            err instanceof OctapAuthError ? { status: err.status, body: err.body } : {},
          );
    }
  }

  /**
   * Sends a code by SMS to a phone number the signed-in customer wants to add, or change theirs to.
   * `consent` must be `true`: the customer agreed, on your page, to share the number with you.
   * Vietnamese mobile numbers only for now, such as `0912 345 678`. Fails with `api-error` and
   * status 409 for a number another customer has, 429 while another code can't be sent yet.
   */
  async sendPhoneCode(
    input: { phoneNumber: string; consent: boolean },
    options: RequestOptions = {},
  ): Promise<SentPhoneCode> {
    const customerToken = await this.getIdToken();
    return this.api.post<SentPhoneCode>('/v1/identity/phone/send', { ...input, customerToken }, options);
  }

  /**
   * Confirms the number with the code `sendPhoneCode` sent. It replaces the customer's old number,
   * which is then free. Fails with `api-error` and status 400 for a wrong or expired code.
   */
  async confirmPhone(
    input: { phoneNumber: string; code: string },
    options: RequestOptions = {},
  ): Promise<CustomerPhone> {
    const customerToken = await this.getIdToken();
    return this.api.post<CustomerPhone>('/v1/identity/phone/confirm', { ...input, customerToken }, options);
  }

  /** Ends the session on this page. */
  async signOut(): Promise<void> {
    this.endSession();
  }

  private requireSession(): StoredSession {
    if (!this.session) {
      throw new OctapAuthError('not-signed-in', 'No customer is signed in.');
    }
    if (Date.now() >= this.session.signer.expiresAt) {
      this.endSession();
      throw new OctapAuthError('session-expired', 'The signing session expired. Sign in again.');
    }
    return this.session;
  }

  private endSession(): void {
    const hadSession = this.session !== null;
    if (this.session) this.forgetKey(this.session.signer.publicKey);
    this.signInGeneration++;
    this.store.clear();
    this.session = null;
    this.scheduleExpiry();
    this.renderButton();
    if (hadSession) this.notify();
  }

  /** Lets an open page notice expiry without waiting for a call to fail. Only runs in a browser. */
  private scheduleExpiry(): void {
    if (typeof window === 'undefined') return;
    window.clearTimeout(this.expiryTimer);
    if (!this.session) return;
    const remaining = this.session.signer.expiresAt - Date.now();
    this.expiryTimer = window.setTimeout(
      () => {
        if (this.session && Date.now() >= this.session.signer.expiresAt) this.endSession();
        else this.scheduleExpiry();
      },
      Math.min(Math.max(remaining, 0), MAX_TIMER_MS),
    );
  }

  /** Best effort: an unreachable frame drops the key at its session's end anyway. */
  private forgetKey(publicKey: string): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    this.signer.request('forget', { publicKey }).catch(() => undefined);
  }

  private notify(): void {
    for (const listener of this.listeners) this.call(listener);
  }

  /** One merchant listener's bug must not undo a sign-in, or stop the other listeners. */
  private call(listener: AuthStateListener): void {
    try {
      listener(this.currentUser);
    } catch (err: unknown) {
      console.error('An onAuthStateChanged listener threw:', err);
    }
  }

  private reportError(err: unknown): void {
    const error =
      err instanceof OctapAuthError
        ? err
        : new OctapAuthError('api-error', err instanceof Error ? err.message : String(err));
    try {
      this.button?.options.onError?.(error);
    } catch (handlerError: unknown) {
      console.error('The onError handler threw:', handlerError);
    }
  }

  /** Shows the sign-in button while nobody is signed in, and nothing while someone is. */
  private renderButton(): void {
    if (!this.button || typeof document === 'undefined') return;
    const { element, options } = this.button;
    if (this.currentUser) {
      element.replaceChildren();
      return;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = options.label ?? 'Sign in with Google';
    if (options.className) button.className = options.className;
    button.addEventListener('click', () => {
      this.signIn().catch((err: unknown) => this.reportError(err));
    });
    element.replaceChildren(button);
  }
}

function signerError(reply: SignerReply): OctapAuthError {
  if (!reply.ok && reply.error === 'refused') {
    return new OctapAuthError('signing-refused', reply.message ?? 'OctaP refused to sign this transaction.');
  }
  if (!reply.ok && reply.error === 'declined') {
    return new OctapAuthError('signing-declined', reply.message ?? 'The customer cancelled. Nothing was signed.');
  }
  return new OctapAuthError(
    'signer-unavailable',
    !reply.ok && reply.message ? reply.message : "OctaP's signer could not complete this request.",
  );
}

export function createOctapAuth(options: OctapAuthOptions): OctapAuth {
  return new OctapAuth(options);
}
