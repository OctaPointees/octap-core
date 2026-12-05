import type {
  CreateVoucherRequest,
  UpdateVoucherRequest,
  GrantVoucherRequest,
  ReissueVoucherRequest,
  PrepareVoucherUseRequest,
  PrepareVoucherUsesRequest,
  FinalizeVoucherUseRequest,
  CreateVoucherBatchRequest,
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
