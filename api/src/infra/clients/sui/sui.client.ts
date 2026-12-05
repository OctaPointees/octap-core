import { Injectable, Logger } from '@nestjs/common';
import {
  OctapChainClient,
  eventField,
  operationShardIndex,
  TESTNET_OCTAP_PACKAGE_CONFIG,
  MAINNET_OCTAP_PACKAGE_CONFIG,
  type OctapNetwork,
  type OctapProgramConfig,
  type SignedChainTransaction,
  type SubmittedChainTransaction,
  TESTNET_OCTAP_AUDIT_CONFIG,
  MAINNET_OCTAP_AUDIT_CONFIG,
  buildSealEvidenceTransaction,
  latestEvidenceSealId,
  type OctapAuditConfig,
  type SealEvidenceParams,
} from '@octap/chain';
import { suiSealReader, type OnChainSeal, type SealReader } from '@octap/verify';
import { configForNetwork } from './network-config.js';
import { ISSUER_SIGNER, loadSigner, memoizeSigner } from './signer.js';

export interface ChainCallResult extends SubmittedChainTransaction {
  /** Convenience lookup: the first value of `field` on any event named `::<eventSuffix>`. */
  eventField<T = unknown>(eventSuffix: string, field: string): T | undefined;
}

function toChainCallResult(result: SubmittedChainTransaction): ChainCallResult {
  return {
    ...result,
    eventField: (eventSuffix, field) => eventField(result, eventSuffix, field) as never,
  };
}

/**
 * Worker-only adapter to `@octap/chain`. Registered in `worker.module.ts`, never in
 * `infra/infrastructure.module.ts` — `AppModule` (the internet-facing HTTP process) has no reason
 * to reach the issuer signer at all, only the worker process that actually dispatches chain
 * transactions does. The signer is the AWS KMS key in `SUI_ISSUER_KMS_KEY_ID` (or, off mainnet,
 * the raw `SUI_ISSUER_PRIVATE_KEY`) — see `signer.ts`.
 *
 * Program-agnostic: every call takes the calling organization's `OctapProgramConfig`, resolved
 * from its `programs` row by `domain/programs`' `resolveProgramConfig`. Only the package id is
 * global (one published `octap` package per network).
 */
@Injectable()
export class SuiClientService {
  private readonly logger = new Logger(SuiClientService.name);
  private readonly network: OctapNetwork = (process.env.SUI_NETWORK as OctapNetwork | undefined) ?? 'testnet';
  private chainClient?: OctapChainClient;
  private readonly issuerSigner = memoizeSigner(() => loadSigner(ISSUER_SIGNER, this.network, this.logger));

  private get client(): OctapChainClient {
    if (!this.chainClient) {
      const pkg = configForNetwork(
        this.network,
        { testnet: TESTNET_OCTAP_PACKAGE_CONFIG, mainnet: MAINNET_OCTAP_PACKAGE_CONFIG },
        'octap package',
      );
      this.chainClient = new OctapChainClient({ network: this.network, package: pkg });
    }
    return this.chainClient;
  }

  /** The address every call in this service signs with — for stamping `blockchainTransactions.sender`. */
  async issuerAddress(): Promise<string> {
    return (await this.issuerSigner()).toSuiAddress();
  }

  async openAccount(program: OctapProgramConfig, beneficiary: string): Promise<ChainCallResult> {
    const tx = this.client.buildOpenAccountTransaction({
      issuerCapId: program.issuerCapId,
      programId: program.programControlId,
      beneficiary,
    });
    tx.setGasBudget(50_000_000);
    this.logger.log(`opening credit account for ${beneficiary} in program ${program.programControlId}`);
    return toChainCallResult(await this.client.signAndExecute(tx, await this.issuerSigner()));
  }

  /**
   * Builds and signs an `earn` without sending it, so the caller can persist `digest` first and
   * resolve an outcome-unknown `execute` by digest later (OCT-52). Throwing here is definitive:
   * nothing was sent.
   */
  async signEarn(
    program: OctapProgramConfig,
    params: {
      accountId: string;
      purchaseAmount: number;
      /** The campaign's boost; 10000 (1x) when no campaign applies. */
      campaignMultiplierBps: number;
      /** The boosting campaign's UUID; absent at 1x. */
      campaignId?: string;
      /** The customer's membership level's boost (OCT-411); 10000 (1x) when none applies. */
      levelMultiplierBps: number;
      /** The boosting level's UUID; absent at 1x. */
      levelId?: string;
      operationKey: string;
    },
  ): Promise<SignedChainTransaction> {
    const operationKey = new TextEncoder().encode(params.operationKey);
    const { operationShardId, budgetShardId } = selectShards(program, operationKey);
    const tx = this.client.buildEarnTransaction({
      issuerCapId: program.issuerCapId,
      programId: program.programControlId,
      policyId: program.policyVersionId,
      accountId: params.accountId,
      operationShardId,
      budgetShardId,
      purchaseAmount: params.purchaseAmount,
      campaignMultiplierBps: params.campaignMultiplierBps,
      ...(params.campaignId ? { campaignId: uuidBytes(params.campaignId) } : {}),
      levelMultiplierBps: params.levelMultiplierBps,
      ...(params.levelId ? { levelId: uuidBytes(params.levelId) } : {}),
      operationKey,
    });
    tx.setGasBudget(50_000_000);
    this.logger.log(
      `earn ${params.purchaseAmount} purchase units at ${params.campaignMultiplierBps}/${params.levelMultiplierBps} bps (campaign/level) -> account ${params.accountId} in program ${program.programControlId}`,
    );
    return this.client.sign(tx, await this.issuerSigner());
  }

  /**
   * Builds and signs a `reverse_earn` of the earn recorded under `operationKey`, without sending
   * it (same digest-first contract as `signEarn`). Routed to the shard pair that owns the key — the
   * one the earn itself was recorded in and debited from.
   */
  async signReverseEarn(
    program: OctapProgramConfig,
    params: { accountId: string; operationKey: string },
  ): Promise<SignedChainTransaction> {
    const operationKey = new TextEncoder().encode(params.operationKey);
    const { operationShardId, budgetShardId } = selectShards(program, operationKey);
    const tx = this.client.buildReverseEarnTransaction({
      issuerCapId: program.issuerCapId,
      accountId: params.accountId,
      operationShardId,
      budgetShardId,
      operationKey,
    });
    tx.setGasBudget(50_000_000);
    this.logger.log(`reverse earn ${params.operationKey} on account ${params.accountId}`);
    return this.client.sign(tx, await this.issuerSigner());
  }

  /** Builds and signs a `reverse_redeem` of the redemption named `reference`, without sending it. */
  async signReverseRedeem(
    program: OctapProgramConfig,
    params: { accountId: string; reference: string },
  ): Promise<SignedChainTransaction> {
    const tx = this.client.buildReverseRedeemTransaction({
      issuerCapId: program.issuerCapId,
      accountId: params.accountId,
      reference: new TextEncoder().encode(params.reference),
    });
    tx.setGasBudget(50_000_000);
    this.logger.log(`reverse redeem ${params.reference} on account ${params.accountId}`);
    return this.client.sign(tx, await this.issuerSigner());
  }

  /** Builds and signs a `publish_terms`, without sending it. */
  async signPublishVoucherTerms(
    program: OctapProgramConfig,
    params: {
      voucherId: string;
      terms: Uint8Array;
      pointsCost: number;
      startsAtMs: number;
      expiresAtMs: number;
      useDurationMs: number;
    },
  ): Promise<SignedChainTransaction> {
    const tx = this.client.buildPublishVoucherTermsTransaction({
      issuerCapId: program.issuerCapId,
      programId: program.programControlId,
      reference: new TextEncoder().encode(params.voucherId),
      terms: params.terms,
      pointsCost: params.pointsCost,
      startsAtMs: params.startsAtMs,
      expiresAtMs: params.expiresAtMs,
      useDurationMs: params.useDurationMs,
    });
    // Up to 8 KB of terms is stored on-chain, which costs more than the other calls here.
    tx.setGasBudget(100_000_000);
    this.logger.log(`publishing voucher terms for ${params.voucherId} in program ${program.programControlId}`);
    return this.client.sign(tx, await this.issuerSigner());
  }

  /** Builds and signs a `grant_voucher`, without sending it. */
  async signGrantVoucher(
    program: OctapProgramConfig,
    params: { accountId: string; termsId: string; reference: string },
  ): Promise<SignedChainTransaction> {
    const tx = this.client.buildGrantVoucherTransaction({
      issuerCapId: program.issuerCapId,
      accountId: params.accountId,
      termsId: params.termsId,
      reference: new TextEncoder().encode(params.reference),
    });
    tx.setGasBudget(50_000_000);
    this.logger.log(`granting voucher ${params.reference} to account ${params.accountId}`);
    return this.client.sign(tx, await this.issuerSigner());
  }

  /** Builds and signs a `cancel_voucher`, without sending it. */
  async signCancelVoucher(
    program: OctapProgramConfig,
    params: { accountId: string; reference: string },
  ): Promise<SignedChainTransaction> {
    const tx = this.client.buildCancelVoucherTransaction({
      issuerCapId: program.issuerCapId,
      accountId: params.accountId,
      reference: new TextEncoder().encode(params.reference),
    });
    tx.setGasBudget(50_000_000);
    this.logger.log(`cancelling voucher ${params.reference} on account ${params.accountId}`);
    return this.client.sign(tx, await this.issuerSigner());
  }

  /** Read-only: the program a `CreditAccount` was opened in, or null if the object doesn't exist. */
  async creditAccountProgramId(accountId: string): Promise<string | null> {
    return this.client.creditAccountProgramId(accountId);
  }

  /** Sends a transaction from a `sign*` method. Throwing here means the outcome is unknown, not failed. */
  async execute(signed: SignedChainTransaction): Promise<ChainCallResult> {
    this.logger.log(`executing ${signed.digest}`);
    return toChainCallResult(await this.client.executeSigned(signed));
  }

  /** The Sui network evidence seals go to (OCT-77): the same one as the ledger. */
  get evidenceNetwork(): OctapNetwork {
    return this.network;
  }

  private get auditConfig(): OctapAuditConfig {
    return configForNetwork(
      this.network,
      { testnet: TESTNET_OCTAP_AUDIT_CONFIG, mainnet: MAINNET_OCTAP_AUDIT_CONFIG },
      'octap_audit package',
    );
  }

  /** The `octap_audit` package seals are made under, for the seal's reference. */
  get evidencePackageId(): string {
    return this.auditConfig.packageId;
  }

  /**
   * Seals one evidence period (`evidence_seal::seal`), signed by the issuer key, which holds the
   * `SealerCap`. Throwing after the send means the outcome is unknown: ask `latestEvidenceSeal`.
   */
  async sealEvidence(params: SealEvidenceParams): Promise<ChainCallResult> {
    const tx = buildSealEvidenceTransaction(this.auditConfig, params);
    tx.setGasBudget(20_000_000);
    this.logger.log(`sealing evidence of ${params.organizationId} for ${new Date(params.periodStartMs).toISOString()}`);
    return toChainCallResult(await this.client.signAndExecute(tx, await this.issuerSigner()));
  }

  /** The organization's latest seal as the chain holds it, or null before its first. */
  async latestEvidenceSeal(organizationId: string): Promise<OnChainSeal | null> {
    const id = await latestEvidenceSealId(this.client.rpc, this.auditConfig, organizationId);
    return id ? this.sealReader.readSeal(id) : null;
  }

  private get sealReader(): SealReader {
    this.evidenceSealReader ??= suiSealReader(this.network);
    return this.evidenceSealReader;
  }
  private evidenceSealReader?: SealReader;

  // No `redeem()` wrapper here, deliberately: `credit_account::redeem` requires
  // `sender == beneficiary` (contracts/sui/credit_account.move), and this service only ever signs
  // with the IssuerCap holder's key. A worker calling redeem would abort on-chain with
  // `ENotBeneficiary` every single time — not an edge case to handle, a guarantee the beneficiary
  // consent invariant is actually enforced. Submitting a redeem needs the end user's own
  // signature (zkLogin — docs/roadmap.md "Identity", not started), which means building the
  // unsigned transaction via `OctapChainClient.buildRedeemTransaction` for the client to sign is
  // an HTTP-request-shaped feature, not a worker job; add it there once zkLogin exists instead of
  // routing it through this service.
}

/**
 * The operation/budget shard pair that owns `operationKey`. Both share one index by design (see
 * `budget_shard.move`), so a program's two shard lists must be the same non-zero length.
 */
export function selectShards(
  config: Pick<OctapProgramConfig, 'operationShardIds' | 'budgetShardIds'>,
  operationKey: Uint8Array,
): { operationShardId: string; budgetShardId: string } {
  const shardCount = config.operationShardIds.length;
  if (shardCount === 0 || config.budgetShardIds.length !== shardCount) {
    throw new Error(
      `Sui chain adapter: program has ${shardCount} operation shard(s) and ${config.budgetShardIds.length} budget shard(s); expected the same non-zero count`,
    );
  }
  const index = operationShardIndex(operationKey, shardCount);
  return { operationShardId: config.operationShardIds[index], budgetShardId: config.budgetShardIds[index] };
}

/** A UUID's 16 bytes, as `credit_account::earn` takes a campaign id. */
function uuidBytes(id: string): Uint8Array {
  const hex = id.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error(`Not a UUID: ${id}`);
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}
