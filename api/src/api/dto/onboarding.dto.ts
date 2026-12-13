import type {
  ConsolePhoneCodeRequest,
  ConsolePhoneVerifyRequest,
  ConsoleProfileInput,
  ApplicationCheckInput,
  CertificateSubmission,
  VerificationReviewRequest,
  OnboardingStepInput,
  PlatformOnboardingMetricsQuery,
  PlatformAccountQuery,
  PlatformAccountLimitInput,
  IdentityConsentInput,
  IdentityAccessQuery,
  IdentityDataAlertResolution,
} from '@octap/contracts';
import type { Wire } from './console.dto.js';

export type ConsolePhoneCodeBodyDto = Wire<ConsolePhoneCodeRequest>;
export type ConsolePhoneVerifyBodyDto = Wire<ConsolePhoneVerifyRequest>;
export type ConsoleProfileBodyDto = Wire<ConsoleProfileInput>;
export type ApplicationCheckBodyDto = Wire<ApplicationCheckInput>;
export type VerificationReviewBodyDto = Wire<VerificationReviewRequest>;
export type OnboardingStepBodyDto = Wire<OnboardingStepInput>;
export type PlatformOnboardingMetricsQueryDto = Wire<PlatformOnboardingMetricsQuery>;
export type PlatformAccountQueryDto = Wire<PlatformAccountQuery>;
export type IdentityConsentBodyDto = Wire<IdentityConsentInput>;
export type IdentityAccessQueryDto = Wire<IdentityAccessQuery>;
export type IdentityDataAlertResolutionBodyDto = Wire<IdentityDataAlertResolution>;
export type PlatformAccountLimitBodyDto = Wire<PlatformAccountLimitInput>;
/** The text fields of the certificate's multipart body; the file comes as `file`. */
export type VerificationCertificateBodyDto = Wire<CertificateSubmission>;
/** The text fields of the multipart body; the photos come as files. */
export interface VerificationSubmitBodyDto {
  /** The challenge token. */
  token: string;
  /** `true` if the photos were flipped like a mirror. */
  mirrored?: string;
  /** The legal representative's CCCD, 12 digits, for a company. */
  nationalId?: string;
}
