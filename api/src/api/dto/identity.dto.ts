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

/** `DATE_OF_BIRTH`, `GENDER`, `ADDRESS`: what a new customer is asked for besides name and phone. */
export interface SignInProfileFieldsBodyDto {
  fields: Array<'DATE_OF_BIRTH' | 'GENDER' | 'ADDRESS'>;
}

/** The phone step of a new customer's sign-in (OCT-280). */
export interface SignInPhoneBodyDto {
  requestId: string;
  /** A Vietnamese mobile number: `0912 345 678` or `+84 912 345 678`. */
  phoneNumber: string;
  /** The customer agrees to share the number with the business. Must be `true`. */
  consent: boolean;
  /** The customer's name, 1 to 80 characters, saved once the number is verified. Google's name when left out. */
  displayName?: string;
  /**
   * `YYYY-MM-DD`, from 1900 to today. Like `gender` and `address`: optional, accepted only when the
   * business's sign-in page asks for it, saved and shared with the business once the number is verified.
   */
  dateOfBirth?: string;
  gender?: 'MALE' | 'FEMALE' | 'OTHER';
  /** Up to 200 characters. */
  address?: string;
}

/** A returning customer joining a business (OCT-424): share their verified number with it or not. */
export interface SignInPhoneShareBodyDto {
  requestId: string;
  /** `true` to share the number with this business; `false` joins it without the number. */
  share: boolean;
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
