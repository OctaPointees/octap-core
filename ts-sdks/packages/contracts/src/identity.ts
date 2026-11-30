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

/** The web origins whose pages may receive a customer's sign-in for one organization (OCT-394). */
export interface SignInOriginsDto {
  /** e.g. `https://shop.example`; `http://localhost:3000` for development. Empty refuses every page. */
  origins: string[];
}
