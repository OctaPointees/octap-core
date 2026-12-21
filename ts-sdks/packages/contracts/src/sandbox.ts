import type { EarnPointsResponse, FinalizePosRedemptionResponse } from './loyalty.js';

/**
 * The sandbox, driven from the console (OCT-433): an Owner or a Business Developer, or the assistant
 * on their behalf, earns and redeems for a member on the sandbox ledger and starts it over. Nothing
 * here reaches a real balance, the chain or a webhook (OCT-297). Each earn and redemption is recorded
 * under one of the organization's active sandbox write keys, as if that key had made it.
 */

/** `POST /v1/console/organizations/{organizationId}/sandbox/members/{memberId}/earn` */
export interface ConsoleSandboxEarnInput {
  /** Purchase amount in the program currency's minor unit, as for `POST /v1/credits/earn`. */
  purchaseAmount: number;
  /** A campaign whose earn boost applies, as for a live earn; null or omitted for none. */
  campaignId?: string | null;
  /** The campaign the business set to apply on its own comes first, as for a live earn. */
  preferAutoApply?: boolean;
  /** Repeat it to retry the same earn. A new one when left out. */
  idempotencyKey?: string;
  /** The sandbox write key to record it under. The newest one when left out. @format uuid */
  credentialId?: string;
}

/** `POST /v1/console/organizations/{organizationId}/sandbox/members/{memberId}/redeem`: reserved and settled at once. */
export interface ConsoleSandboxRedeemInput {
  pointsAmount: number;
  /** The discount on the order, in `currency`'s major units. */
  discountAmount: number;
  /** ISO 4217 code, e.g. `VND`. */
  currency: string;
  /** Your order id. `sandbox-…` when left out. */
  orderReference?: string;
  /** Repeat it to retry the same redemption. A new one when left out. */
  idempotencyKey?: string;
  /** The sandbox write key to record it under. The newest one when left out. @format uuid */
  credentialId?: string;
}

export type ConsoleSandboxEarnResult = EarnPointsResponse;
export type ConsoleSandboxRedeemResult = FinalizePosRedemptionResponse;

/** `DELETE /v1/console/organizations/{organizationId}/sandbox`: every sandbox balance and transaction, gone. */
export interface ConsoleSandboxReset {
  isSandbox: true;
  balancesCleared: number;
  transactionsCleared: number;
}
