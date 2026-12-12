/** The zkLogin proof for the merchant page's own ephemeral key, as `@mysten/sui/zklogin` reads it. */
export interface ZkLoginProofInputs {
  proofPoints: { a: string[]; b: string[][]; c: string[] };
  issBase64Details: { value: string; indexMod4: number };
  headerBase64: string;
  addressSeed: string;
}

/**
 * What Core's hosted sign-in page posts to the merchant page that opened it (OCT-394), and the
 * response of `POST /v1/identity/sign-in/complete`. Google's id_token is not in it.
 */
export interface CustomerSignInResult {
  /** For the merchant's backend to check with `verifyCustomer`. Valid for this organization only. */
  customerToken: string;
  user: {
    endUserId: string;
    /** The customer's `organizationEndUserId` in this organization. */
    memberId: string;
    suiAddress: string;
  };
  /** Lets the page sign with its ephemeral key until `expiresAt` (ms since the epoch). */
  signer: { proof: ZkLoginProofInputs; maxEpoch: number; expiresAt: number };
}

/**
 * `POST /v1/identity/sign-in/complete` for a new customer (OCT-280): Google is done, but sign-in
 * finishes only once they verify a phone number on the same page. Nothing is enrolled or returned
 * until then.
 */
export interface CustomerSignInPhoneRequired {
  phoneRequired: true;
  /** The name on the customer, from Google, that the page offers to keep or change. */
  displayName: string | null;
}

/**
 * `POST /v1/identity/sign-in/complete` for a customer who has a verified number and joins this business
 * for the first time (OCT-424): the page asks once whether to share the number with it, with no new
 * code, then posts `…/sign-in/phone/share`. Nothing is enrolled or returned until then.
 */
export interface CustomerSignInPhoneShare {
  phoneShareRequired: true;
  /** The last 4 digits of the customer's number, so they know which one they share. */
  phoneNumberEnding: string;
}

/** `POST /v1/identity/sign-in/phone/share`: whether the customer shares their number with this business. */
export interface ShareSignInPhoneRequest {
  requestId: string;
  /** `true` to share it; `false` joins the business without it. */
  share: boolean;
}

/** `POST /v1/identity/sign-in/phone`: the number the code goes to, and the customer's consent. */
export interface SendSignInPhoneCodeRequest {
  requestId: string;
  /** A Vietnamese mobile number: `0912 345 678` or `+84 912 345 678`. */
  phoneNumber: string;
  /** The customer agrees to share the number with the business. Must be `true`. */
  consent: boolean;
  /**
   * The customer's name, 1 to 80 characters. Saved only once the number is verified. A name that
   * differs from Google's is the customer's own from then on: later sign-ins don't replace it.
   */
  displayName?: string;
}

/** A phone code was sent: to this number, kept as `+84…`. */
export interface SentPhoneCode {
  phoneNumber: string;
  expiresAt: string;
  /** When another code can be asked for. */
  resendAfter: string;
}

/** `POST /v1/identity/sign-in/phone/verify`: the code sent by the last `…/sign-in/phone`. */
export interface VerifySignInPhoneRequest {
  requestId: string;
  code: string;
}

/**
 * `POST /v1/identity/phone/send` (OCT-280): a signed-in customer adds or changes their number, with
 * the customer token from `@octap/browser-sdk`'s sign-in.
 */
export interface SendCustomerPhoneCodeRequest {
  customerToken: string;
  phoneNumber: string;
  consent: boolean;
}

/** `POST /v1/identity/phone/confirm`: the number and the code sent to it. */
export interface ConfirmCustomerPhoneRequest {
  customerToken: string;
  phoneNumber: string;
  code: string;
}

/** The customer's verified number, after `…/phone/confirm`. */
export interface CustomerPhone {
  phoneNumber: string;
  phoneVerifiedAt: string;
}

export interface CompleteCustomerSignInRequest {
  requestId: string;
  /** Google's credential, posted by Core's own sign-in page. */
  credential: string;
}

export interface VerifyCustomerRequest {
  /** The customer token from `@octap/browser-sdk`'s `getIdToken()`. */
  idToken: string;
}

export interface VerifyCustomerResponse {
  /** Null only when the customer's account was removed after they signed in. */
  endUserId: string | null;
  suiAddress: string;
  /** The `organizationEndUserId` in the calling organization; null if the membership was removed. */
  memberId: string | null;
  /** True only when reward operations will accept this member: enrolled and not blocked. */
  active: boolean;
}

/**
 * A detail a business may ask a new customer for on the sign-in page, besides their name and phone
 * number. The customer may leave any of them empty.
 */
export type SignInProfileField = 'DATE_OF_BIRTH' | 'GENDER' | 'ADDRESS';

/** How a customer describes their gender, when a business asks. */
export type CustomerGender = 'MALE' | 'FEMALE' | 'OTHER';

/** The details an organization's sign-in page asks a new customer for, besides name and phone. */
export interface SignInProfileFieldsDto {
  /** In the page's order (date of birth, gender, address); empty asks for name and phone only. */
  fields: Array<'DATE_OF_BIRTH' | 'GENDER' | 'ADDRESS'>;
}

/** The web origins whose pages may receive a customer's sign-in for one organization (OCT-394). */
export interface SignInOriginsDto {
  /** e.g. `https://shop.example`; `http://localhost:3000` for development. Empty refuses every page. */
  origins: string[];
}

/**
 * `POST /v1/identity/signer/approve`: Core's yes to the signing frame. Given only for a transaction
 * Core built and sponsored for this organization that still waits for the customer's signature.
 */
export interface SignerApproval {
  /** Base64 BLAKE2b-256 of the transaction's intent message: exactly what the session key signs. */
  signingDigest: string;
}
