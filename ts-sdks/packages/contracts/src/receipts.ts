/**
 * Public receipts: what anyone holding a receipt link sees of one voucher or one points change, with
 * no sign-in. A receipt carries nothing personal: no name, email, phone, member id, order reference,
 * purchase amount or merchant metadata. What it does carry about the chain (digests, the account
 * and terms objects) is public on Sui already; the page reads them to check the chain itself.
 */
import type { LedgerRecord } from './ledger.js';
import type { LoyaltyTxType } from './loyalty.js';

/**
 * Who approved a step on the chain.
 * - `CUSTOMER`: the customer's own key signed it; the chain refuses anyone else's.
 * - `OCTAP_FOR_BUSINESS`: OctaP's issuer key recorded it on the business's behalf.
 */
export type ReceiptSigner = 'CUSTOMER' | 'OCTAP_FOR_BUSINESS';

export type ReceiptStepKind =
  | 'POINTS_EARNED'
  | 'POINTS_SPENT'
  /** An earn the business took back, whole. */
  | 'POINTS_TAKEN_BACK'
  /** Points given back for a refunded redemption or a cancelled paid voucher. */
  | 'POINTS_RETURNED'
  | 'POINTS_EXPIRED'
  | 'POINTS_ADJUSTED'
  /** Points spent on the customer's account by something OctaP didn't prepare (T-L2). */
  | 'POINTS_SPENT_UNPREPARED'
  /** OctaP gave back points taken by something it didn't prepare (T-L2). */
  | 'POINTS_RETURNED_BY_OCTAP'
  | 'VOUCHER_CLAIMED'
  | 'VOUCHER_GRANTED'
  | 'VOUCHER_USED'
  | 'VOUCHER_CANCELLED';

/** One step of a receipt. */
export interface ReceiptStep {
  kind: ReceiptStepKind;
  /** Points moved by this step, never negative: `kind` says which way. Null when none moved. */
  points: number | null;
  /** Null for a step nobody signs, such as an expiry the chain applies by its own clock. */
  signedBy: ReceiptSigner | null;
  /** When the step happened in OctaP. */
  at: string;
  /** Its write to the chain; null when nothing goes to the chain for it. */
  ledger: LedgerRecord | null;
}

/** The business that issued the points or voucher. */
export interface ReceiptIssuer {
  name: string;
  logoUrl: string | null;
  /** True only once the business's identity was checked. Never guessed. */
  verifiedBusiness: boolean;
}

/** Where to check the receipt on the chain yourself. */
export interface ReceiptChain {
  network: 'testnet' | 'mainnet';
  /** The customer's `CreditAccount` with this business; null before it exists. */
  creditAccountId: string | null;
}

/**
 * A voucher copy as the customer sees it. `ISSUING`: claimed or given, not yet confirmed on the
 * chain. `IN_USE`: the customer signed a use that is not confirmed yet. Both read "Verifying…".
 */
export type ReceiptVoucherStatus = 'ISSUING' | 'AVAILABLE' | 'IN_USE' | 'USED' | 'EXPIRED' | 'CANCELLED';

export interface VoucherReceipt {
  kind: 'VOUCHER';
  issuer: ReceiptIssuer;
  chain: ReceiptChain;
  voucher: {
    title: string;
    description: string | null;
    discountType: string | null;
    discountValue: number | null;
    status: ReceiptVoucherStatus;
    /** The customer's own deadline; null for none. */
    expiresAt: string | null;
    /** The frozen `VoucherTerms` object; null until the terms were published. */
    termsObjectId: string | null;
  };
  /** Oldest first: issued (claimed or granted), used, cancelled. */
  steps: ReceiptStep[];
}

export interface TransactionReceipt {
  kind: 'TRANSACTION';
  issuer: ReceiptIssuer;
  chain: ReceiptChain;
  transactionType: LoyaltyTxType;
  step: ReceiptStep;
}

export type PublicReceipt = VoucherReceipt | TransactionReceipt;
