/**************************************************************
 * THIS FILE IS GENERATED AND SHOULD NOT BE MANUALLY MODIFIED *
 **************************************************************/


/**
 * `CreditAccount` is the on-chain source of truth for one beneficiary's spendable
 * credits under one program. Balances are never a single integer: they are a set
 * of expiry buckets, consumed nearest-expiry first, because the business rule is
 * "use-it-or-lose-it by date," not "spend any credit you own."
 * 
 * Anti-replay for `operation_key` is enforced on-chain by `earn` via the program's
 * `OperationShard`s, on top of PostgreSQL's idempotency key, and every earn is
 * debited from the program's `BudgetShard` for the same key. `operation_key` is
 * also emitted on `CreditEarned` so the event can be correlated with the off-chain
 * command that caused it.
 * 
 * Reversals are issuer operations, separate from the earn/redeem they undo:
 * `reverse_earn` removes exactly the bucket one earn created (and refunds its
 * budget), aborting if that bucket was already partly spent or expired instead of
 * silently clawing back less; `reverse_redeem` gives a redemption's credits back
 * as a non-expiring balance. Each original can be reversed at most once, enforced
 * here, not only in PostgreSQL.
 * 
 * A customer's voucher is a record in this account, not an object they hold: it
 * cannot be transferred, and `use_voucher` is the only way to mark it used. Its
 * promise lives in the frozen `VoucherTerms` it points to.
 */

import { MoveStruct, normalizeMoveArguments, type RawTransactionArgument } from '../utils/index.js';
import { bcs } from '@mysten/sui/bcs';
import { type Transaction } from '@mysten/sui/transactions';
import * as table from './deps/sui/table.js';
const $moduleName = 'octap::credit_account';
export const Bucket = new MoveStruct({ name: `${$moduleName}::Bucket`, fields: {
        expires_at_ms: bcs.u64(),
        amount: bcs.u64(),
        /**
         * Unique per account, assigned at `earn`, so `reverse_earn` can find the one
         * bucket its earn created even among same-expiry buckets.
         */
        seq: bcs.u64()
    } });
export const Redemption = new MoveStruct({ name: `${$moduleName}::Redemption`, fields: {
        amount: bcs.u64(),
        reversed: bcs.bool()
    } });
export const VoucherRecord = new MoveStruct({ name: `${$moduleName}::VoucherRecord`, fields: {
        terms_id: bcs.Address,
        /** Zero for a granted voucher, which has nothing to refund. */
        points_paid: bcs.u64(),
        status: bcs.u8(),
        issued_at_ms: bcs.u64()
    } });
export const CreditAccount = new MoveStruct({ name: `${$moduleName}::CreditAccount`, fields: {
        id: bcs.Address,
        program_id: bcs.Address,
        beneficiary: bcs.Address,
        buckets: bcs.vector(Bucket),
        next_bucket_seq: bcs.u64(),
        /**
         * Credits given back by `reverse_redeem`: they never expire, and `redeem` spends
         * them only after every live bucket.
         */
        non_expiring: bcs.u64(),
        /** `reference` of every `redeem` -> what it spent. */
        redemptions: table.Table,
        /** `reference` of every voucher -> its record. */
        vouchers: table.Table,
        lifetime_earned: bcs.u64(),
        lifetime_redeemed: bcs.u64()
    } });
export const CreditAccountOpened = new MoveStruct({ name: `${$moduleName}::CreditAccountOpened`, fields: {
        account_id: bcs.Address,
        program_id: bcs.Address,
        beneficiary: bcs.Address
    } });
export const CreditEarned = new MoveStruct({ name: `${$moduleName}::CreditEarned`, fields: {
        account_id: bcs.Address,
        program_id: bcs.Address,
        beneficiary: bcs.Address,
        amount: bcs.u64(),
        /**
         * The boost this earn was given in total: `BASE_MULTIPLIER_BPS` (10_000) for an
         * ordinary one. The campaign's and the level's extra are added, capped at
         * `MAX_MULTIPLIER_BPS`.
         */
        multiplier_bps: bcs.u64(),
        /** The campaign's own boost, `BASE_MULTIPLIER_BPS` when no campaign applied. */
        campaign_multiplier_bps: bcs.u64(),
        /**
         * The campaign that gave a boost (its UUID's 16 bytes), empty when none did, so a
         * boosted earn on the ledger names the campaign it is matched against.
         */
        campaign_id: bcs.vector(bcs.u8()),
        /**
         * The customer's membership level's own boost, `BASE_MULTIPLIER_BPS` when none
         * applied.
         */
        level_multiplier_bps: bcs.u64(),
        /** The membership level that gave a boost (its UUID's 16 bytes), empty when none did. */
        level_id: bcs.vector(bcs.u8()),
        bucket_expires_at_ms: bcs.u64(),
        operation_key: bcs.vector(bcs.u8())
    } });
export const CreditRedeemed = new MoveStruct({ name: `${$moduleName}::CreditRedeemed`, fields: {
        account_id: bcs.Address,
        program_id: bcs.Address,
        beneficiary: bcs.Address,
        amount: bcs.u64(),
        reference: bcs.vector(bcs.u8())
    } });
export const CreditEarnReversed = new MoveStruct({ name: `${$moduleName}::CreditEarnReversed`, fields: {
        account_id: bcs.Address,
        program_id: bcs.Address,
        beneficiary: bcs.Address,
        amount: bcs.u64(),
        operation_key: bcs.vector(bcs.u8())
    } });
export const CreditRedeemReversed = new MoveStruct({ name: `${$moduleName}::CreditRedeemReversed`, fields: {
        account_id: bcs.Address,
        program_id: bcs.Address,
        beneficiary: bcs.Address,
        amount: bcs.u64(),
        reference: bcs.vector(bcs.u8())
    } });
export const VoucherClaimed = new MoveStruct({ name: `${$moduleName}::VoucherClaimed`, fields: {
        account_id: bcs.Address,
        program_id: bcs.Address,
        beneficiary: bcs.Address,
        terms_id: bcs.Address,
        points_paid: bcs.u64(),
        reference: bcs.vector(bcs.u8()),
        /** The record's `issued_at_ms`: the voucher's own use deadline counts from it. */
        issued_at_ms: bcs.u64()
    } });
export const VoucherGranted = new MoveStruct({ name: `${$moduleName}::VoucherGranted`, fields: {
        account_id: bcs.Address,
        program_id: bcs.Address,
        beneficiary: bcs.Address,
        terms_id: bcs.Address,
        reference: bcs.vector(bcs.u8()),
        /** The record's `issued_at_ms`: the voucher's own use deadline counts from it. */
        issued_at_ms: bcs.u64()
    } });
export const VoucherUsed = new MoveStruct({ name: `${$moduleName}::VoucherUsed`, fields: {
        account_id: bcs.Address,
        program_id: bcs.Address,
        beneficiary: bcs.Address,
        terms_id: bcs.Address,
        reference: bcs.vector(bcs.u8())
    } });
export const VoucherCancelled = new MoveStruct({ name: `${$moduleName}::VoucherCancelled`, fields: {
        account_id: bcs.Address,
        program_id: bcs.Address,
        beneficiary: bcs.Address,
        terms_id: bcs.Address,
        points_refunded: bcs.u64(),
        reference: bcs.vector(bcs.u8())
    } });
export const CreditExpired = new MoveStruct({ name: `${$moduleName}::CreditExpired`, fields: {
        account_id: bcs.Address,
        program_id: bcs.Address,
        amount: bcs.u64()
    } });
export interface OpenAccountArguments {
    issuer: RawTransactionArgument<string>;
    program: RawTransactionArgument<string>;
    beneficiary: RawTransactionArgument<string>;
}
export interface OpenAccountOptions {
    package?: string;
    arguments: OpenAccountArguments | [
        issuer: RawTransactionArgument<string>,
        program: RawTransactionArgument<string>,
        beneficiary: RawTransactionArgument<string>
    ];
}
/**
 * Opens a new shared `CreditAccount` for `beneficiary` under `program`. Gated by
 * `IssuerCap` (rather than left permissionless) so that account creation follows
 * the same enrollment the organization already runs off-chain, instead of letting
 * anyone spam shared objects.
 */
export function openAccount(options: OpenAccountOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        null,
        'address'
    ] satisfies (string | null)[];
    const parameterNames = ["issuer", "program", "beneficiary"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'open_account',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface EarnArguments {
    issuer: RawTransactionArgument<string>;
    program: RawTransactionArgument<string>;
    policy: RawTransactionArgument<string>;
    account: RawTransactionArgument<string>;
    operationShard: RawTransactionArgument<string>;
    budgetShard: RawTransactionArgument<string>;
    purchaseAmount: RawTransactionArgument<number | bigint>;
    campaignMultiplierBps: RawTransactionArgument<number | bigint>;
    campaignId: RawTransactionArgument<Array<number>>;
    levelMultiplierBps: RawTransactionArgument<number | bigint>;
    levelId: RawTransactionArgument<Array<number>>;
    operationKey: RawTransactionArgument<Array<number>>;
}
export interface EarnOptions {
    package?: string;
    arguments: EarnArguments | [
        issuer: RawTransactionArgument<string>,
        program: RawTransactionArgument<string>,
        policy: RawTransactionArgument<string>,
        account: RawTransactionArgument<string>,
        operationShard: RawTransactionArgument<string>,
        budgetShard: RawTransactionArgument<string>,
        purchaseAmount: RawTransactionArgument<number | bigint>,
        campaignMultiplierBps: RawTransactionArgument<number | bigint>,
        campaignId: RawTransactionArgument<Array<number>>,
        levelMultiplierBps: RawTransactionArgument<number | bigint>,
        levelId: RawTransactionArgument<Array<number>>,
        operationKey: RawTransactionArgument<Array<number>>
    ];
}
/**
 * Mints a new expiry bucket of credits computed from the program's active policy.
 * The amount is derived on-chain from `purchase_amount` and `policy`'s earn ratio
 * rather than trusted from the caller, which is what makes the policy an enforced
 * rule instead of a suggestion.
 *
 * Two boosts can raise the policy's rate for this one earn: a time-boxed campaign's
 * (`campaign_multiplier_bps`) and the customer's membership level's
 * (`level_multiplier_bps`). Each is `10_000` when it doesn't apply, and anything
 * outside `[10_000, 100_000]` (1x to 10x) aborts `EInvalidMultiplier`. Their extras
 * are added: 1.5x and 2x give 2.5x. The total is capped at 10x. The amount is still
 * debited from the budget shard, so a boost can never mint past the program's
 * issuance budget.
 *
 * Each boost names what gave it, emitted on `CreditEarned`: `campaign_id` and
 * `level_id` are 16 bytes when their boost is above 1x, and empty at 1x. Anything
 * else aborts `EInvalidCampaign` or `EInvalidLevel`.
 *
 * `operation_shard` and `budget_shard` must be the program's shards that own
 * `operation_key` (see `operation_shard::shard_index_for`): a replayed key aborts
 * `operation_shard::EDuplicateOperation`, and an earn that would overdraw its
 * budget shard aborts `budget_shard::EBudgetExceeded`.
 */
export function earn(options: EarnOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        null,
        null,
        null,
        null,
        null,
        'u64',
        'u64',
        'vector<u8>',
        'u64',
        'vector<u8>',
        'vector<u8>',
        '0x2::clock::Clock'
    ] satisfies (string | null)[];
    const parameterNames = ["issuer", "program", "policy", "account", "operationShard", "budgetShard", "purchaseAmount", "campaignMultiplierBps", "campaignId", "levelMultiplierBps", "levelId", "operationKey"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'earn',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface CombinedMultiplierBpsArguments {
    campaignMultiplierBps: RawTransactionArgument<number | bigint>;
    levelMultiplierBps: RawTransactionArgument<number | bigint>;
}
export interface CombinedMultiplierBpsOptions {
    package?: string;
    arguments: CombinedMultiplierBpsArguments | [
        campaignMultiplierBps: RawTransactionArgument<number | bigint>,
        levelMultiplierBps: RawTransactionArgument<number | bigint>
    ];
}
/** Both boosts' extras added to 1x, capped at 10x: 1.5x and 2x give 2.5x. */
export function combinedMultiplierBps(options: CombinedMultiplierBpsOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        'u64',
        'u64'
    ] satisfies (string | null)[];
    const parameterNames = ["campaignMultiplierBps", "levelMultiplierBps"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'combined_multiplier_bps',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface RedeemArguments {
    account: RawTransactionArgument<string>;
    cost: RawTransactionArgument<number | bigint>;
    reference: RawTransactionArgument<Array<number>>;
}
export interface RedeemOptions {
    package?: string;
    arguments: RedeemArguments | [
        account: RawTransactionArgument<string>,
        cost: RawTransactionArgument<number | bigint>,
        reference: RawTransactionArgument<Array<number>>
    ];
}
/**
 * Debits `cost` credits, consuming the nearest-to-expiry bucket(s) first and the
 * non-expiring balance last. Requires the beneficiary's own signature
 * (`sender == beneficiary`): there is no path for an organization or admin to
 * spend on a member's behalf, matching the non-transferable, consent-gated
 * redemption rule. `reference` must be new to this account
 * (`EDuplicateRedemption`): it is what `reverse_redeem` later names.
 */
export function redeem(options: RedeemOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        'u64',
        'vector<u8>',
        '0x2::clock::Clock'
    ] satisfies (string | null)[];
    const parameterNames = ["account", "cost", "reference"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'redeem',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface ClaimVoucherArguments {
    account: RawTransactionArgument<string>;
    terms: RawTransactionArgument<string>;
    reference: RawTransactionArgument<Array<number>>;
}
export interface ClaimVoucherOptions {
    package?: string;
    arguments: ClaimVoucherArguments | [
        account: RawTransactionArgument<string>,
        terms: RawTransactionArgument<string>,
        reference: RawTransactionArgument<Array<number>>
    ];
}
/**
 * Spends the terms' points and records the voucher in one transaction, so a
 * customer never pays without holding the voucher. The price comes from the frozen
 * terms, not the caller. `reference` also names the debit, so `CreditRedeemed` and
 * `reverse_redeem` work as they do for `redeem`.
 */
export function claimVoucher(options: ClaimVoucherOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        null,
        'vector<u8>',
        '0x2::clock::Clock'
    ] satisfies (string | null)[];
    const parameterNames = ["account", "terms", "reference"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'claim_voucher',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface GrantVoucherArguments {
    issuer: RawTransactionArgument<string>;
    account: RawTransactionArgument<string>;
    terms: RawTransactionArgument<string>;
    reference: RawTransactionArgument<Array<number>>;
}
export interface GrantVoucherOptions {
    package?: string;
    arguments: GrantVoucherArguments | [
        issuer: RawTransactionArgument<string>,
        account: RawTransactionArgument<string>,
        terms: RawTransactionArgument<string>,
        reference: RawTransactionArgument<Array<number>>
    ];
}
/**
 * Gives the customer a voucher without spending their points, so it needs no
 * customer signature. Only using it does.
 */
export function grantVoucher(options: GrantVoucherOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        null,
        null,
        'vector<u8>',
        '0x2::clock::Clock'
    ] satisfies (string | null)[];
    const parameterNames = ["issuer", "account", "terms", "reference"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'grant_voucher',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface UseVoucherArguments {
    account: RawTransactionArgument<string>;
    terms: RawTransactionArgument<string>;
    reference: RawTransactionArgument<Array<number>>;
}
export interface UseVoucherOptions {
    package?: string;
    arguments: UseVoucherArguments | [
        account: RawTransactionArgument<string>,
        terms: RawTransactionArgument<string>,
        reference: RawTransactionArgument<Array<number>>
    ];
}
/**
 * Marks the voucher used. Requires the beneficiary's own signature: there is no
 * path for an organization or admin to use a customer's voucher.
 */
export function useVoucher(options: UseVoucherOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        null,
        'vector<u8>',
        '0x2::clock::Clock'
    ] satisfies (string | null)[];
    const parameterNames = ["account", "terms", "reference"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'use_voucher',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface CancelVoucherArguments {
    issuer: RawTransactionArgument<string>;
    account: RawTransactionArgument<string>;
    reference: RawTransactionArgument<Array<number>>;
}
export interface CancelVoucherOptions {
    package?: string;
    arguments: CancelVoucherArguments | [
        issuer: RawTransactionArgument<string>,
        account: RawTransactionArgument<string>,
        reference: RawTransactionArgument<Array<number>>
    ];
}
/**
 * Cancels a paid, unused voucher and refunds its points in one transaction, as
 * non-expiring credits like `reverse_redeem`. An issuer can only take back a
 * voucher by returning what it cost: a granted voucher cannot be cancelled.
 */
export function cancelVoucher(options: CancelVoucherOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        null,
        'vector<u8>'
    ] satisfies (string | null)[];
    const parameterNames = ["issuer", "account", "reference"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'cancel_voucher',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface ReverseEarnArguments {
    issuer: RawTransactionArgument<string>;
    account: RawTransactionArgument<string>;
    operationShard: RawTransactionArgument<string>;
    budgetShard: RawTransactionArgument<string>;
    operationKey: RawTransactionArgument<Array<number>>;
}
export interface ReverseEarnOptions {
    package?: string;
    arguments: ReverseEarnArguments | [
        issuer: RawTransactionArgument<string>,
        account: RawTransactionArgument<string>,
        operationShard: RawTransactionArgument<string>,
        budgetShard: RawTransactionArgument<string>,
        operationKey: RawTransactionArgument<Array<number>>
    ];
}
/**
 * Undoes the earn recorded under `operation_key`: removes the bucket it created
 * and refunds its amount to the budget shard it was debited from. Issuer-only, for
 * the issuer's own program. `operation_shard` and `budget_shard` must own
 * `operation_key`, as for `earn`.
 *
 * Aborts `EBucketUnavailable` if that bucket no longer holds the full earned
 * amount (partly redeemed) or has expired: a reversal never claws back less than
 * the earn, nor takes credits from another bucket. A second reversal of the same
 * key aborts `operation_shard::EAlreadyReversed`.
 */
export function reverseEarn(options: ReverseEarnOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        null,
        null,
        null,
        'vector<u8>',
        '0x2::clock::Clock'
    ] satisfies (string | null)[];
    const parameterNames = ["issuer", "account", "operationShard", "budgetShard", "operationKey"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'reverse_earn',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface ReverseRedeemArguments {
    issuer: RawTransactionArgument<string>;
    account: RawTransactionArgument<string>;
    reference: RawTransactionArgument<Array<number>>;
}
export interface ReverseRedeemOptions {
    package?: string;
    arguments: ReverseRedeemArguments | [
        issuer: RawTransactionArgument<string>,
        account: RawTransactionArgument<string>,
        reference: RawTransactionArgument<Array<number>>
    ];
}
/**
 * Gives back what the `redeem` named `reference` spent, as non-expiring credits
 * (matching the off-chain ledger, where a reversed redemption's add-back has no
 * expiry bucket). Issuer-only, for the issuer's own program; at most once per
 * `reference`.
 */
export function reverseRedeem(options: ReverseRedeemOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        null,
        'vector<u8>'
    ] satisfies (string | null)[];
    const parameterNames = ["issuer", "account", "reference"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'reverse_redeem',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface SpendableArguments {
    account: RawTransactionArgument<string>;
}
export interface SpendableOptions {
    package?: string;
    arguments: SpendableArguments | [
        account: RawTransactionArgument<string>
    ];
}
/**
 * Read-only spendable total as of `clock`, for API/indexer reconciliation against
 * the PostgreSQL projection without needing a transaction.
 */
export function spendable(options: SpendableOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        '0x2::clock::Clock'
    ] satisfies (string | null)[];
    const parameterNames = ["account"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'spendable',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface VoucherIsUsedArguments {
    account: RawTransactionArgument<string>;
    reference: RawTransactionArgument<Array<number>>;
}
export interface VoucherIsUsedOptions {
    package?: string;
    arguments: VoucherIsUsedArguments | [
        account: RawTransactionArgument<string>,
        reference: RawTransactionArgument<Array<number>>
    ];
}
/**
 * `true` once `use_voucher` has marked this voucher used. Aborts for an unknown
 * voucher.
 */
export function voucherIsUsed(options: VoucherIsUsedOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        'vector<u8>'
    ] satisfies (string | null)[];
    const parameterNames = ["account", "reference"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'voucher_is_used',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface VoucherIsCancelledArguments {
    account: RawTransactionArgument<string>;
    reference: RawTransactionArgument<Array<number>>;
}
export interface VoucherIsCancelledOptions {
    package?: string;
    arguments: VoucherIsCancelledArguments | [
        account: RawTransactionArgument<string>,
        reference: RawTransactionArgument<Array<number>>
    ];
}
/**
 * `true` once `cancel_voucher` has cancelled this voucher. Aborts for an unknown
 * voucher.
 */
export function voucherIsCancelled(options: VoucherIsCancelledOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null,
        'vector<u8>'
    ] satisfies (string | null)[];
    const parameterNames = ["account", "reference"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'voucher_is_cancelled',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface BeneficiaryArguments {
    account: RawTransactionArgument<string>;
}
export interface BeneficiaryOptions {
    package?: string;
    arguments: BeneficiaryArguments | [
        account: RawTransactionArgument<string>
    ];
}
export function beneficiary(options: BeneficiaryOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null
    ] satisfies (string | null)[];
    const parameterNames = ["account"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'beneficiary',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}
export interface ProgramIdArguments {
    account: RawTransactionArgument<string>;
}
export interface ProgramIdOptions {
    package?: string;
    arguments: ProgramIdArguments | [
        account: RawTransactionArgument<string>
    ];
}
export function programId(options: ProgramIdOptions) {
    const packageAddress = options.package ?? '0xd4bc461c880a35e156255a508bacb3a767f50eeb2260c734fff9a5893765af3b';
    const argumentsTypes = [
        null
    ] satisfies (string | null)[];
    const parameterNames = ["account"];
    return (tx: Transaction) => tx.moveCall({
        package: packageAddress,
        module: 'credit_account',
        function: 'program_id',
        arguments: normalizeMoveArguments(options.arguments, argumentsTypes, parameterNames),
    });
}