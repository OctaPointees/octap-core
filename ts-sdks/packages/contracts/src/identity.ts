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
 * `POST /v1/identity/sign-in/complete` for a customer new to this business: Google is done, but sign-in
 * finishes only once they give this business a name and verify a phone number on the same page. A
 * customer of other businesses is asked too: each business keeps its own name and number for them.
 * Nothing is enrolled or returned until then.
 */
export interface CustomerSignInPhoneRequired {
  phoneRequired: true;
  /** Google's name for the customer, that the page offers to keep or change. */
  displayName: string | null;
}

/**
 * @deprecated Core no longer answers with it: a customer new to a business now gives it a number and
 * verifies it (`CustomerSignInPhoneRequired`), even when another business has one for them.
 */
export interface CustomerSignInPhoneShare {
  phoneShareRequired: true;
  /** The last 4 digits of the customer's number, so they know which one they share. */
  phoneNumberEnding: string;
}

/** @deprecated `POST /v1/identity/sign-in/phone/share` is gone, with `CustomerSignInPhoneShare`. */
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
  /** The customer agrees to give the business their name, number and details. Must be `true`. */
  consent: boolean;
  /** The name to give this business, 1 to 80 characters. Saved only once the number is verified. */
  displayName?: string;
  dateOfBirth?: string;
  gender?: CustomerGender;
  address?: string;
  occupation?: string;
  monthlyIncome?: CustomerIncomeBand;
  maritalStatus?: CustomerMaritalStatus;
  /**
   * `true`: the customer agrees to get offers from this business by email, SMS or Zalo. Separate from
   * `consent`, and never required. Only for a channel the business asks about.
   */
  marketingEmail?: boolean;
  marketingSms?: boolean;
  marketingZalo?: boolean;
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
 * What a business may ask a customer new to it on the sign-in page, besides their name and phone
 * number, in the page's order: details the customer may leave empty, then whether it may send them
 * offers on each `MARKETING_*` channel, a box each, unticked until the customer ticks it.
 */
export type SignInProfileField =
  | 'DATE_OF_BIRTH'
  | 'GENDER'
  | 'ADDRESS'
  | 'OCCUPATION'
  | 'MONTHLY_INCOME'
  | 'MARITAL_STATUS'
  | 'MARKETING_EMAIL'
  | 'MARKETING_SMS'
  | 'MARKETING_ZALO';

/** A channel a business may send a member offers on, once the member agreed to it there. */
export type MarketingChannel = 'EMAIL' | 'SMS' | 'ZALO';

/** How a customer describes their gender, when a business asks. */
export type CustomerGender = 'MALE' | 'FEMALE' | 'OTHER';

/** A customer's monthly income, as a band in VND (millions), when a business asks. */
export type CustomerIncomeBand = 'UNDER_5M' | 'FROM_5M_TO_10M' | 'FROM_10M_TO_20M' | 'FROM_20M_TO_50M' | 'OVER_50M';

/** A customer's marital status, when a business asks. Left empty: they'd rather not say. */
export type CustomerMaritalStatus = 'SINGLE' | 'MARRIED' | 'DIVORCED' | 'WIDOWED';

/** The details an organization's sign-in page asks a new customer for, besides name and phone. */
export interface SignInProfileFieldsDto {
  /**
   * In the page's order (date of birth, gender, address, occupation, monthly income, marital status,
   * then the marketing channels: email, SMS, Zalo); empty asks for name and phone only.
   */
  fields: Array<
    | 'DATE_OF_BIRTH'
    | 'GENDER'
    | 'ADDRESS'
    | 'OCCUPATION'
    | 'MONTHLY_INCOME'
    | 'MARITAL_STATUS'
    | 'MARKETING_EMAIL'
    | 'MARKETING_SMS'
    | 'MARKETING_ZALO'
  >;
}

/** The web origins whose pages may receive a customer's sign-in for one organization (OCT-394). */
export interface SignInOriginsDto {
  /** e.g. `https://shop.example`; `http://localhost:3000` for development. Empty refuses every page. */
  origins: string[];
}

/** Who cancelled a hold before the customer signed it. */
export type CancelledBy = 'BUSINESS' | 'CUSTOMER';

/**
 * `POST /v1/identity/signer/decline`: the customer pressed Cancel in OctaP's box. What was held for
 * the transaction (points, or the vouchers of a use) is given back at once. Answered only for bytes
 * Core prepared for this organization that still wait for the customer; anything else, including a
 * second decline once the hold was given back, is a 404. Recorded as cancelled by the customer
 * (`CancelledBy` `CUSTOMER`): it means through this route, which the store's page could also call.
 */
export interface SignerDecline {
  status: 'CANCELLED';
}

/**
 * `POST /v1/identity/signer/approve`: Core's yes to the signing frame. Given only for a transaction
 * Core built and sponsored for this organization that still waits for the customer's signature.
 */
export interface SignerApproval {
  /** Base64 BLAKE2b-256 of the transaction's intent message: exactly what the session key signs. */
  signingDigest: string;
  /**
   * What the transaction does, in Core's words: the frame shows it to the customer, who confirms
   * before anything is signed. Built from what Core holds for these bytes, never from the store.
   */
  summary: SignerSummary;
}

/** What a transaction waiting for the customer's signature does, as the signing frame shows it. */
export interface SignerSummary {
  /** Points spent at the till, a voucher bought with points, or vouchers used on an order. */
  kind: 'POINTS_REDEMPTION' | 'VOUCHER_CLAIM' | 'VOUCHER_USE';
  /** The organization's name, as its members see it. */
  organizationName: string;
  /** Points leaving the customer's balance. 0 for a voucher use. */
  pointsAmount: number;
  /** The voucher claimed, or each voucher used. Empty for a points redemption. */
  vouchers: SignerSummaryVoucher[];
}

export interface SignerSummaryVoucher {
  title: string;
  code: string | null;
}
