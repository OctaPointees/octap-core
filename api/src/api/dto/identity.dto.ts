export interface VerifyCustomerBodyDto {
  idToken: string;
}

export interface CompleteSignInBodyDto {
  requestId: string;
  credential: string;
}

export interface SignInOriginsBodyDto {
  origins: string[];
}

/** The phone step of a new customer's sign-in (OCT-280). */
export interface SignInPhoneBodyDto {
  requestId: string;
  /** A Vietnamese mobile number: `0912 345 678` or `+84 912 345 678`. */
  phoneNumber: string;
  /** The customer agrees to share the number with the business. Must be `true`. */
  consent: boolean;
}

export interface SignInPhoneVerifyBodyDto {
  requestId: string;
  /** The 6-digit code sent to the number. */
  code: string;
}

/** A signed-in customer adds or changes their number: a code to the new number first. */
export interface CustomerPhoneSendBodyDto {
  /** The customer token from the sign-in (`getIdToken()` in `@octap/browser-sdk`). */
  customerToken: string;
  phoneNumber: string;
  consent: boolean;
}

export interface CustomerPhoneConfirmBodyDto {
  customerToken: string;
  phoneNumber: string;
  code: string;
}
