import type {
  CreateLicenseOrderRequest,
  CreateLicensePlanRequest,
  IgnorePaymentTransferRequest,
  PaymentTransferListQuery,
  PlatformLicenseListQuery,
  PayPaymentTransferRequest,
  RefundPaymentTransferRequest,
  RenewLicenseRequest,
  UpdateLicensePlanRequest,
} from '@octap/contracts';

export type CreateLicensePlanBodyDto = CreateLicensePlanRequest;
export type UpdateLicensePlanBodyDto = UpdateLicensePlanRequest;
export type RenewLicenseBodyDto = RenewLicenseRequest;
export type CreateLicenseOrderBodyDto = CreateLicenseOrderRequest;
export type PaymentTransferListQueryDto = PaymentTransferListQuery;
export type PayPaymentTransferBodyDto = PayPaymentTransferRequest;
export type RefundPaymentTransferBodyDto = RefundPaymentTransferRequest;
export type IgnorePaymentTransferBodyDto = IgnorePaymentTransferRequest;
export type PlatformLicenseListQueryDto = PlatformLicenseListQuery;

/** `GET /v1/platform/license-orders`: one organization's pending orders, or every one's. */
export interface PlatformLicenseOrderQueryDto {
  organizationId?: string;
}
