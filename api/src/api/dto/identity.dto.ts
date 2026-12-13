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

/** What a customer new to the business is asked for besides name and phone, in the page's order. */
export interface SignInProfileFieldsBodyDto {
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

/** The phone step of a sign-in by a customer new to the business (OCT-280). */
export interface SignInPhoneBodyDto {
  requestId: string;
  /** A Vietnamese mobile number: `0912 345 678` or `+84 912 345 678`. */
  phoneNumber: string;
  /** The customer agrees to give the business the number and the details below. Must be `true`. */
  consent: boolean;
  /** The name the business keeps for them, 1 to 80 characters, once the number is verified. Google's name when left out. */
  displayName?: string;
  /**
   * `YYYY-MM-DD`, from 1900 to today. Like the details after it: optional, accepted only when the
   * business's sign-in page asks for it, and given to the business once the number is verified.
   */
  dateOfBirth?: string;
  gender?: 'MALE' | 'FEMALE' | 'OTHER';
  /** Up to 200 characters. */
  address?: string;
  /** Up to 100 characters. */
  occupation?: string;
  /** A band in VND (millions). */
  monthlyIncome?: 'UNDER_5M' | 'FROM_5M_TO_10M' | 'FROM_10M_TO_20M' | 'FROM_20M_TO_50M' | 'OVER_50M';
  maritalStatus?: 'SINGLE' | 'MARRIED' | 'DIVORCED' | 'WIDOWED';
  /**
   * `true`: the customer agrees to get offers from the business by email. Like SMS and Zalo after it:
   * separate from `consent`, never required, and `true` only for a channel the page asks about.
   */
  marketingEmail?: boolean;
  marketingSms?: boolean;
  marketingZalo?: boolean;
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
