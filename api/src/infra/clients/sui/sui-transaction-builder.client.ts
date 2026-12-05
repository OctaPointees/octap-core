import { Injectable } from '@nestjs/common';
import {
  OctapChainClient,
  TESTNET_OCTAP_PACKAGE_CONFIG,
  MAINNET_OCTAP_PACKAGE_CONFIG,
  type OctapNetwork,
  type OctapPackageConfig,
  type SubmittedChainTransaction,
  type CreditAccountEventPage,
  type PolicyVersionDetails,
} from '@octap/chain';

function packageConfig(network: OctapNetwork): OctapPackageConfig {
  if (network === 'testnet') {
    return TESTNET_OCTAP_PACKAGE_CONFIG;
  }
  if (network === 'mainnet' && MAINNET_OCTAP_PACKAGE_CONFIG) {
    return MAINNET_OCTAP_PACKAGE_CONFIG;
  }
  throw new Error(`Sui transaction builder: no package configured for network "${network}"`);
}

/**
 * HTTP-process-safe counterpart to `SuiClientService`: builds unsigned transaction *kind* bytes
 * only. There is no signer anywhere in this class and it never reads `SUI_ISSUER_PRIVATE_KEY`,
 * so — unlike `infra/clients/sui/sui.module.ts` — it's safe to register in
 * `infra/infrastructure.module.ts` and reach from `AppModule`. See `sui.client.ts`'s `redeem()`
 * doc comment for why building the redeem transaction kind lives here instead of there: it's an
 * HTTP-request-shaped capability (the end user signs it), not a worker job.
 */
@Injectable()
export class SuiTransactionBuilderClient {
  private readonly network: OctapNetwork = (process.env.SUI_NETWORK as OctapNetwork | undefined) ?? 'testnet';
  private readonly packageId = packageConfig(this.network).packageId;
  private chainClient?: OctapChainClient;

  private get client(): OctapChainClient {
    if (!this.chainClient) {
      this.chainClient = new OctapChainClient({ network: this.network, package: { packageId: this.packageId } });
    }
    return this.chainClient;
  }

  /** The only Move call this class's redeem builder can ever produce — for sponsorship allowlists. */
  get redeemMoveCallTarget(): string {
    return `${this.packageId}::credit_account::redeem`;
  }

  /** The only Move call `buildClaimVoucherTransactionKind` can produce. */
  get claimVoucherMoveCallTarget(): string {
    return `${this.packageId}::credit_account::claim_voucher`;
  }

  /** The only Move call `buildUseVoucherTransactionKind` can produce. */
  get useVoucherMoveCallTarget(): string {
    return `${this.packageId}::credit_account::use_voucher`;
  }

  /** Builds `credit_account::claim_voucher`'s transaction kind. The price comes from the terms. */
  async buildClaimVoucherTransactionKind(params: {
    accountId: string;
    termsId: string;
    reference: Uint8Array;
  }): Promise<Uint8Array> {
    const tx = this.client.buildClaimVoucherTransaction(params);
    return tx.build({ client: this.client.rpc, onlyTransactionKind: true });
  }

  /** Builds one `credit_account::use_voucher` call per voucher, all in one transaction kind. */
  async buildUseVoucherTransactionKind(params: {
    accountId: string;
    uses: Array<{ termsId: string; reference: Uint8Array }>;
  }): Promise<Uint8Array> {
    const tx = this.client.buildUseVouchersTransaction(params);
    return tx.build({ client: this.client.rpc, onlyTransactionKind: true });
  }

  /** Builds `credit_account::redeem`'s transaction kind: no sender, no gas, nothing signed yet. */
  async buildRedeemTransactionKind(params: {
    accountId: string;
    cost: bigint;
    reference: Uint8Array;
  }): Promise<Uint8Array> {
    const tx = this.client.buildRedeemTransaction(params);
    return tx.build({ client: this.client.rpc, onlyTransactionKind: true });
  }

  /**
   * Reads back a transaction this process never signed — e.g. one Enoki executed on the
   * beneficiary's behalf after `previewSponsoredRedeem` — so the caller can confirm it landed
   * and read its events. No signer involved; safe here for the same reason the rest of this
   * class is.
   */
  async waitForTransaction(digest: string): Promise<SubmittedChainTransaction> {
    return this.client.waitForTransaction(digest);
  }

  /** A budget shard's remaining points. No signer involved. */
  async budgetShardRemaining(shardId: string): Promise<bigint> {
    return this.client.budgetShardRemaining(shardId);
  }

  /** The chain's own spendable total for a `CreditAccount` (a simulated read); null if none. */
  async creditAccountSpendable(accountId: string): Promise<bigint | null> {
    return this.client.creditAccountSpendable(accountId);
  }

  /** A published policy version's rules and publication, from the frozen object; null if none. */
  async policyVersionDetails(policyVersionId: string): Promise<PolicyVersionDetails | null> {
    return this.client.policyVersionDetails(policyVersionId);
  }

  /** One lookup by digest, no polling; null if the chain has no such transaction. Read-only. */
  async findTransaction(digest: string): Promise<SubmittedChainTransaction | null> {
    return this.client.findTransaction(digest);
  }

  async currentEpoch(): Promise<bigint> {
    return this.client.currentEpoch();
  }

  /**
   * Read-only event stream for `domain/indexer` — no signer, same reasoning as the rest of this class.
   * Throws `ChainHistoryPrunedError` when the node no longer holds the checkpoints the request needs.
   */
  async listCreditAccountEvents(options: {
    after?: string | null;
    limit?: number;
    order?: 'ascending' | 'descending';
  }): Promise<CreditAccountEventPage> {
    try {
      return await this.client.listCreditAccountEvents(options);
    } catch (err: unknown) {
      throw toChainHistoryPrunedError(err) ?? err;
    }
  }

  /** The node's latest checkpoint sequence number. Read-only. */
  async latestCheckpoint(): Promise<bigint> {
    const { response } = await this.client.rpc.ledgerService.getServiceInfo({});
    if (response.checkpointHeight === undefined) throw new Error('Sui node reported no checkpoint height');
    return BigInt(response.checkpointHeight);
  }
}

/**
 * The node pruned the checkpoints a request needed, e.g. a stored `listEvents` cursor older than its
 * retained window. `lowestAvailableCheckpoint` is that node's lower bound, read from its own error:
 * the public endpoint balances across nodes whose bounds differ, so another call's
 * `getServiceInfo` would not describe the node that refused.
 */
export class ChainHistoryPrunedError extends Error {
  constructor(
    message: string,
    readonly lowestAvailableCheckpoint: bigint | null,
  ) {
    super(message);
    this.name = 'ChainHistoryPrunedError';
  }
}

/**
 * How far back every node behind the public endpoint still holds history. The endpoint balances
 * across fullnodes whose retained windows differ (testnet: about 6 to 15 days seen, OCT-290/OCT-418),
 * and nothing says which node answers a given read, so one node's lower bound proves nothing about
 * the next read. A transaction younger than this is in every node's history: a lookup that does not
 * find it means it never landed, and its events are still readable. Older than this, "not found"
 * may only mean pruned (checked live: a landed testnet transaction past the window reads `notFound`,
 * like one that never existed). Override for a network that keeps more or less.
 */
export const TRUSTED_CHAIN_HISTORY_MS = Number(process.env.SUI_TRUSTED_HISTORY_MS ?? 3 * 24 * 60 * 60 * 1000);

/** gRPC answers OUT_OF_RANGE: "requested data below earliest available; lowest available checkpoint is N". */
function toChainHistoryPrunedError(err: unknown): ChainHistoryPrunedError | null {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  if (code !== 'OUT_OF_RANGE' || typeof message !== 'string' || !/below earliest available/i.test(message)) {
    return null;
  }
  const lowest = /lowest available checkpoint is (\d+)/i.exec(message)?.[1];
  return new ChainHistoryPrunedError(message, lowest === undefined ? null : BigInt(lowest));
}
