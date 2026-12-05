import { Injectable, Logger } from '@nestjs/common';
import {
  OctapChainClient,
  eventField,
  TESTNET_OCTAP_PACKAGE_CONFIG,
  MAINNET_OCTAP_PACKAGE_CONFIG,
  type OctapNetwork,
  type SubmittedChainTransaction,
} from '@octap/chain';
import { configForNetwork } from './network-config.js';
import { PROGRAM_ADMIN_SIGNER, loadSigner, memoizeSigner } from './signer.js';

export interface ProvisionedProgram {
  programId: string;
  adminCapId: string;
  policyVersionId: string;
  issuerCapId: string;
  /** `OperationShard` ids in shard-index order. */
  operationShardIds: string[];
  /** `BudgetShard` ids in shard-index order; same length as `operationShardIds`. */
  budgetShardIds: string[];
}

/** One `BudgetToppedUp` event: how much a shard got and what it holds now. */
export interface BudgetShardTopUp {
  budgetShardId: string;
  amount: number;
  remaining: number;
}

/** One top-up transaction: its digest, and what each shard holds after it. */
export interface BudgetTopUpResult {
  digest: string;
  shards: BudgetShardTopUp[];
}

/**
 * Splits `amount` across `shardCount` shards the way `budget_shard::create_shards` splits a
 * program's initial budget: evenly, remainder to shard 0. A zero share is left out, since
 * `top_up` aborts on zero.
 */
export function splitTopUp(amount: number, shardCount: number): Array<{ shardIndex: number; amount: number }> {
  const perShard = Math.floor(amount / shardCount);
  const remainder = amount % shardCount;
  return Array.from({ length: shardCount }, (_, shardIndex) => ({
    shardIndex,
    amount: shardIndex === 0 ? perShard + remainder : perShard,
  })).filter((share) => share.amount > 0);
}

/** Every `<eventSuffix>` event's `shard_id`, ordered by its `shard_index`. */
function shardIdsByIndex(result: SubmittedChainTransaction, eventSuffix: string): string[] {
  return result.events
    .filter((e) => e.type.endsWith(`::${eventSuffix}`))
    .map((e) => e.parsedJson as { shard_id: string; shard_index: string })
    .sort((a, b) => Number(a.shard_index) - Number(b.shard_index))
    .map((e) => e.shard_id);
}

/**
 * Worker-only: mints a new on-chain program (`ProgramControl` + `AdminCap`), publishes and
 * activates its policy, issues an `IssuerCap` to `issuerRecipient`, and creates its operation and
 * budget shards — a one-time
 * provisioning action per organization, not a per-request chain call (see `domain/programs`).
 *
 * Signs with the program admin key (`SUI_PROGRAM_ADMIN_KMS_KEY_ID`, or off mainnet the raw
 * `SUI_PROGRAM_ADMIN_PRIVATE_KEY` — see `signer.ts`), deliberately a different key from the
 * issuer's: an `AdminCap` can create programs, pause them, rotate policy, and mint `IssuerCap`s —
 * a much larger blast radius than the earn-only `IssuerCap` signer, so it must never be the same
 * key and must never reach the HTTP process. Registered only in `worker.module.ts`, same rule as
 * `SuiClientService`.
 */
@Injectable()
export class ProgramAdminClient {
  private readonly logger = new Logger(ProgramAdminClient.name);
  private readonly network: OctapNetwork = (process.env.SUI_NETWORK as OctapNetwork | undefined) ?? 'testnet';
  private chainClient?: OctapChainClient;
  private readonly adminSigner = memoizeSigner(() => loadSigner(PROGRAM_ADMIN_SIGNER, this.network, this.logger));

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

  /**
   * Three sequential transactions, not one PTB: `create_program` shares its `ProgramControl`
   * and `publish` freezes its `PolicyVersion` internally, without returning either to the
   * caller, so each one's id is only knowable from *this* transaction's effects — usable as an
   * input to the *next* transaction, never within the same one. Shards ride along in the third
   * transaction rather than a fourth, and their inputs are validated before the first, so adding
   * them introduces no new point where a program can land on-chain half-provisioned.
   */
  async provisionProgram(params: {
    earnBps: number;
    expiryMs: number;
    issuerRecipient: string;
    shardCount: number;
    totalBudget: number;
  }): Promise<ProvisionedProgram> {
    if (!Number.isSafeInteger(params.shardCount) || params.shardCount < 1) {
      throw new Error(`shardCount must be a positive integer, got ${params.shardCount}`);
    }
    if (!Number.isSafeInteger(params.totalBudget) || params.totalBudget < 0) {
      throw new Error(`totalBudget must be a non-negative integer, got ${params.totalBudget}`);
    }

    const createTx = this.client.buildCreateProgramTransaction();
    createTx.setGasBudget(50_000_000);
    const created = await this.client.signAndExecute(createTx, await this.adminSigner());
    if (created.status !== 'success') {
      throw new Error(created.errorMessage ?? 'create_program failed on-chain');
    }
    const programId = eventField<string>(created, 'ProgramCreated', 'program_id');
    const adminCapId = eventField<string>(created, 'ProgramCreated', 'admin_cap_id');
    if (!programId || !adminCapId) {
      throw new Error('create_program did not emit ProgramCreated');
    }
    this.logger.log(`created program ${programId}`);

    const publishTx = this.client.buildPublishPolicyTransaction({
      adminCapId,
      programId,
      version: 1,
      earnBps: params.earnBps,
      expiryMs: params.expiryMs,
    });
    publishTx.setGasBudget(50_000_000);
    const published = await this.client.signAndExecute(publishTx, await this.adminSigner());
    if (published.status !== 'success') {
      throw new Error(published.errorMessage ?? 'policy_version::publish failed on-chain');
    }
    const policyVersionId = eventField<string>(published, 'PolicyPublished', 'policy_version_id');
    if (!policyVersionId) {
      throw new Error('policy_version::publish did not emit PolicyPublished');
    }
    this.logger.log(`published policy ${policyVersionId} for program ${programId}`);

    const activateTx = this.client.buildActivatePolicyAndIssueCapTransaction({
      adminCapId,
      programId,
      policyVersionId,
      issuerRecipient: params.issuerRecipient,
      shards: { shardCount: params.shardCount, totalBudget: params.totalBudget },
    });
    activateTx.setGasBudget(50_000_000);
    const activated = await this.client.signAndExecute(activateTx, await this.adminSigner());
    if (activated.status !== 'success') {
      throw new Error(activated.errorMessage ?? 'activate_policy/issue_cap/create_shards failed on-chain');
    }
    const issuerCapId = eventField<string>(activated, 'IssuerCapIssued', 'issuer_cap_id');
    if (!issuerCapId) {
      throw new Error('program_control::issue_cap did not emit IssuerCapIssued');
    }
    const operationShardIds = shardIdsByIndex(activated, 'OperationShardCreated');
    const budgetShardIds = shardIdsByIndex(activated, 'BudgetShardCreated');
    if (operationShardIds.length !== params.shardCount || budgetShardIds.length !== params.shardCount) {
      throw new Error(
        `create_shards emitted ${operationShardIds.length} operation / ${budgetShardIds.length} budget shard event(s), expected ${params.shardCount} each`,
      );
    }
    this.logger.log(
      `activated policy, issued cap ${issuerCapId}, and created ${params.shardCount} shard pair(s) for program ${programId}`,
    );

    return { programId, adminCapId, policyVersionId, issuerCapId, operationShardIds, budgetShardIds };
  }

  /**
   * Publishes policy `version` with the new `earnBps` and makes it the program's active policy
   * (OCT-341). Two transactions, like provisioning: `publish` freezes the `PolicyVersion` without
   * returning it, so its id is only known from the first transaction's event. Only
   * `activate_policy` follows, never `issue_cap`: the program's `IssuerCap` stays as it is.
   *
   * A publish that lands without the activation leaves a frozen, never-active policy behind,
   * which no earn can use. An activation that lands is the new on-chain truth even when the
   * caller fails to record it, so its id is logged.
   */
  async rotatePolicy(params: {
    adminCapId: string;
    programId: string;
    version: number;
    earnBps: number;
    expiryMs: number;
  }): Promise<{ policyVersionId: string }> {
    const publishTx = this.client.buildPublishPolicyTransaction({
      adminCapId: params.adminCapId,
      programId: params.programId,
      version: params.version,
      earnBps: params.earnBps,
      expiryMs: params.expiryMs,
    });
    publishTx.setGasBudget(50_000_000);
    const published = await this.client.signAndExecute(publishTx, await this.adminSigner());
    if (published.status !== 'success') {
      throw new Error(published.errorMessage ?? 'policy_version::publish failed on-chain');
    }
    const policyVersionId = eventField<string>(published, 'PolicyPublished', 'policy_version_id');
    if (!policyVersionId) {
      throw new Error('policy_version::publish did not emit PolicyPublished');
    }

    const activateTx = this.client.buildActivatePolicyTransaction({
      adminCapId: params.adminCapId,
      programId: params.programId,
      policyVersionId,
    });
    activateTx.setGasBudget(50_000_000);
    const activated = await this.client.signAndExecute(activateTx, await this.adminSigner());
    if (activated.status !== 'success') {
      throw new Error(activated.errorMessage ?? `activate_policy failed on-chain for policy ${policyVersionId}`);
    }
    this.logger.log(
      `activated policy ${policyVersionId} (version ${params.version}, earn_bps ${params.earnBps}) for program ${params.programId}`,
    );
    return { policyVersionId };
  }

  /**
   * Refills a program's budget shards by `amount` credits in total, split like the initial
   * budget (`splitTopUp`), in one transaction. Signed with the `AdminCap` holder's key — the only
   * signer `budget_shard::top_up` accepts.
   */
  async topUpBudget(params: {
    adminCapId: string;
    budgetShardIds: string[];
    amount: number;
  }): Promise<BudgetTopUpResult> {
    if (!Number.isSafeInteger(params.amount) || params.amount < 1) {
      throw new Error(`amount must be a positive integer, got ${params.amount}`);
    }
    if (params.budgetShardIds.length === 0) {
      throw new Error('program has no budget shards to top up');
    }

    const tx = this.client.buildTopUpBudgetTransaction({
      adminCapId: params.adminCapId,
      topUps: splitTopUp(params.amount, params.budgetShardIds.length).map((share) => ({
        budgetShardId: params.budgetShardIds[share.shardIndex],
        amount: share.amount,
      })),
    });
    tx.setGasBudget(50_000_000);
    const result = await this.client.signAndExecute(tx, await this.adminSigner());
    if (result.status !== 'success') {
      throw new Error(result.errorMessage ?? 'budget_shard::top_up failed on-chain');
    }
    const shards = result.events
      .filter((e) => e.type.endsWith('::BudgetToppedUp'))
      .map((e) => e.parsedJson as { shard_id: string; amount: string; remaining: string })
      .map((e) => ({ budgetShardId: e.shard_id, amount: Number(e.amount), remaining: Number(e.remaining) }));
    this.logger.log(`topped up ${shards.length} budget shard(s) by ${params.amount} credits in total`);
    return { digest: result.digest, shards };
  }
}
