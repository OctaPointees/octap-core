import type { ConsolePhoneCodeRequest, ConsolePhoneVerifyRequest, VerificationReviewRequest } from '@octap/contracts';
import type { Wire } from './console.dto.js';

export type ConsolePhoneCodeBodyDto = Wire<ConsolePhoneCodeRequest>;
export type ConsolePhoneVerifyBodyDto = Wire<ConsolePhoneVerifyRequest>;
export type VerificationReviewBodyDto = Wire<VerificationReviewRequest>;
/** The text fields of the multipart body; the photos come as files. */
export interface VerificationSubmitBodyDto {
  /** The challenge token. */
  token: string;
  /** `true` if the photos were flipped like a mirror. */
  mirrored?: string;
  /** The legal representative's CCCD, 12 digits, for a company. */
  nationalId?: string;
}
