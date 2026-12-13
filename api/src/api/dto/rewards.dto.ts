import type {
  CreateVoucherRequest,
  UpdateVoucherRequest,
  GrantVoucherRequest,
  ReissueVoucherRequest,
  PrepareVoucherUseRequest,
  PrepareVoucherUsesRequest,
  FinalizeVoucherUseRequest,
  CreateVoucherBatchRequest,
  VoucherCopyQuery,
} from '@octap/contracts';

export type CreateVoucherBodyDto = CreateVoucherRequest;
export type UpdateVoucherBodyDto = UpdateVoucherRequest;

export interface ClaimVoucherBodyDto {
  organizationEndUserId: string;
  idempotencyKey: string;
}

export type GrantVoucherBodyDto = GrantVoucherRequest;
export type ReissueVoucherBodyDto = ReissueVoucherRequest;
export type PrepareVoucherUseBodyDto = PrepareVoucherUseRequest | PrepareVoucherUsesRequest;
export type FinalizeVoucherUseBodyDto = FinalizeVoucherUseRequest;

export type CreateVoucherBatchBodyDto = CreateVoucherBatchRequest;

/** The query string as it arrives; `RewardsService.listVoucherCopies` checks it. */
export type VoucherCopyQueryDto = { [K in keyof VoucherCopyQuery]: VoucherCopyQuery[K] };

/** `GET …/vouchers` (API key and console): `revoked=true` lists only the revoked ones. */
export interface VoucherListQueryDto {
  revoked?: 'true' | 'false';
}
