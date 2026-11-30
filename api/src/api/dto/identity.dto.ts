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
