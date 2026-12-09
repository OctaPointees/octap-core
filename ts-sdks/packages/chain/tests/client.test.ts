import { describe, expect, it, vi } from 'vitest';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Secp256k1Keypair } from '@mysten/sui/keypairs/secp256k1';
import { Transaction, TransactionDataBuilder } from '@mysten/sui/transactions';
import { ObjectError, SimulationError, TransactionError } from '@mysten/sui/client';
import { verifyTransactionSignature } from '@mysten/sui/verify';
import {
  OctapChainClient,
  TESTNET_OCTAP_PACKAGE_CONFIG,
  eventField,
  moveAbortOf,
  operationShardIndex,
  signerFromPrivateKey,
  transactionExpirationEpoch,
} from '../src/index.js';
import { BudgetShard } from '../src/contracts/octap/budget_shard.js';
import { CreditAccount } from '../src/contracts/octap/credit_account.js';

const PKG = '0x' + 'ab'.repeat(32);
const ID = (n: number) => '0x' + n.toString(16).padStart(64, '0');

/** `package::module::function` of every MoveCall in a built-but-unsigned transaction. */
function moveCalls(tx: Transaction): string[] {
  return tx
    .getData()
    .commands.filter((c) => c.$kind === 'MoveCall')
    .map((c) => `${c.MoveCall!.package}::${c.MoveCall!.module}::${c.MoveCall!.function}`);
}

const client = () => new OctapChainClient({ package: { packageId: PKG } });

describe('OctapChainClient transaction builders', () => {
  it('defaults to the testnet package', () => {
    const tx = new OctapChainClient().buildRedeemTransaction({
      accountId: ID(1),
      cost: 1,
      reference: new Uint8Array(),
    });
    expect(moveCalls(tx)[0].startsWith(TESTNET_OCTAP_PACKAGE_CONFIG.packageId)).toBe(true);
  });

  it('builds one Move call per single-purpose transaction', () => {
    const c = client();
    expect(
      moveCalls(c.buildOpenAccountTransaction({ issuerCapId: ID(1), programId: ID(2), beneficiary: ID(3) })),
    ).toEqual([`${PKG}::credit_account::open_account`]);
    expect(
      moveCalls(
        c.buildEarnTransaction({
          issuerCapId: ID(1),
          programId: ID(2),
          policyId: ID(3),
          accountId: ID(4),
          operationShardId: ID(5),
          budgetShardId: ID(6),
          purchaseAmount: 10_000,
          campaignMultiplierBps: 10_000,
          levelMultiplierBps: 10_000,
          operationKey: new TextEncoder().encode('k'),
        }),
      ),
    ).toEqual([`${PKG}::credit_account::earn`]);
    // A boosted earn names its campaign and its level: 16 bytes each, passed through as pure arguments.
    const boosted = c.buildEarnTransaction({
      issuerCapId: ID(1),
      programId: ID(2),
      policyId: ID(3),
      accountId: ID(4),
      operationShardId: ID(5),
      budgetShardId: ID(6),
      purchaseAmount: 10_000,
      campaignMultiplierBps: 20_000,
      campaignId: new Uint8Array(16).fill(7),
      levelMultiplierBps: 15_000,
      levelId: new Uint8Array(16).fill(9),
      operationKey: new TextEncoder().encode('k'),
    });
    expect(moveCalls(boosted)).toEqual([`${PKG}::credit_account::earn`]);
    expect(moveCalls(c.buildRedeemTransaction({ accountId: ID(1), cost: 5n, reference: new Uint8Array([1]) }))).toEqual(
      [`${PKG}::credit_account::redeem`],
    );
    const reference = new Uint8Array([1]);
    expect(
      moveCalls(
        c.buildPublishVoucherTermsTransaction({
          issuerCapId: ID(1),
          programId: ID(2),
          reference,
          terms: new Uint8Array([2]),
          pointsCost: 5,
          startsAtMs: 0,
          expiresAtMs: 0,
          useDurationMs: 7 * 86_400_000,
        }),
      ),
    ).toEqual([`${PKG}::voucher_terms::publish_terms`]);
    expect(moveCalls(c.buildClaimVoucherTransaction({ accountId: ID(1), termsId: ID(2), reference }))).toEqual([
      `${PKG}::credit_account::claim_voucher`,
    ]);
    expect(
      moveCalls(c.buildGrantVoucherTransaction({ issuerCapId: ID(1), accountId: ID(2), termsId: ID(3), reference })),
    ).toEqual([`${PKG}::credit_account::grant_voucher`]);
    expect(moveCalls(c.buildUseVoucherTransaction({ accountId: ID(1), termsId: ID(2), reference }))).toEqual([
      `${PKG}::credit_account::use_voucher`,
    ]);
    // Several vouchers: one call each, in one transaction the customer signs once.
    expect(
      moveCalls(
        c.buildUseVouchersTransaction({
          accountId: ID(1),
          uses: [
            { termsId: ID(2), reference },
            { termsId: ID(3), reference },
            { termsId: ID(4), reference },
          ],
        }),
      ),
    ).toEqual(Array(3).fill(`${PKG}::credit_account::use_voucher`));
    expect(moveCalls(c.buildCancelVoucherTransaction({ issuerCapId: ID(1), accountId: ID(2), reference }))).toEqual([
      `${PKG}::credit_account::cancel_voucher`,
    ]);
    expect(moveCalls(c.buildCreateProgramTransaction())).toEqual([`${PKG}::program_control::create_program_entry`]);
    expect(
      moveCalls(
        c.buildPublishPolicyTransaction({
          adminCapId: ID(1),
          programId: ID(2),
          version: 1,
          earnBps: 100,
          expiryMs: 1000,
        }),
      ),
    ).toEqual([`${PKG}::policy_version::publish`]);
    expect(
      moveCalls(
        c.buildCreateShardsTransaction({ adminCapId: ID(1), programId: ID(2), shardCount: 2, totalBudget: 10 }),
      ),
    ).toEqual([`${PKG}::operation_shard::create_shards`, `${PKG}::budget_shard::create_shards`]);
  });

  it('builds reverse_earn and reverse_redeem as single Move calls', () => {
    expect(
      moveCalls(
        client().buildReverseEarnTransaction({
          issuerCapId: ID(1),
          accountId: ID(2),
          operationShardId: ID(3),
          budgetShardId: ID(4),
          operationKey: new TextEncoder().encode('k'),
        }),
      ),
    ).toEqual([`${PKG}::credit_account::reverse_earn`]);
    expect(
      moveCalls(
        client().buildReverseRedeemTransaction({
          issuerCapId: ID(1),
          accountId: ID(2),
          reference: new Uint8Array([1]),
        }),
      ),
    ).toEqual([`${PKG}::credit_account::reverse_redeem`]);
  });

  it('tops up each listed budget shard with its own top_up call', () => {
    expect(
      moveCalls(
        client().buildTopUpBudgetTransaction({
          adminCapId: ID(1),
          topUps: [
            { budgetShardId: ID(2), amount: 10 },
            { budgetShardId: ID(3), amount: 5n },
          ],
        }),
      ),
    ).toEqual([`${PKG}::budget_shard::top_up`, `${PKG}::budget_shard::top_up`]);
  });

  it('activate-only rotates the policy without minting another IssuerCap', () => {
    expect(
      moveCalls(
        client().buildActivatePolicyTransaction({ adminCapId: ID(1), programId: ID(2), policyVersionId: ID(3) }),
      ),
    ).toEqual([`${PKG}::program_control::activate_policy`]);
  });

  it('activate+issue_cap optionally creates shards in the same transaction', () => {
    const base = { adminCapId: ID(1), programId: ID(2), policyVersionId: ID(3), issuerRecipient: ID(4) };
    expect(moveCalls(client().buildActivatePolicyAndIssueCapTransaction(base))).toEqual([
      `${PKG}::program_control::activate_policy`,
      `${PKG}::program_control::issue_cap`,
    ]);
    expect(
      moveCalls(
        client().buildActivatePolicyAndIssueCapTransaction({ ...base, shards: { shardCount: 1, totalBudget: 5 } }),
      ),
    ).toEqual([
      `${PKG}::program_control::activate_policy`,
      `${PKG}::program_control::issue_cap`,
      `${PKG}::operation_shard::create_shards`,
      `${PKG}::budget_shard::create_shards`,
    ]);
  });
});

describe('OctapChainClient RPC wrappers', () => {
  const okTx = {
    digest: 'D1',
    status: { success: true },
    events: [{ eventType: `${PKG}::credit_account::CreditEarned`, json: { amount: '1' } }],
  };
  const failedTx = { digest: 'D2', status: { success: false, error: { message: 'MoveAbort 7' } }, events: undefined };

  it('signAndExecute signs first, then sends, waits for the checkpoint, and normalizes success and failure', async () => {
    const c = client();
    const signed = { bytes: new Uint8Array([1]), signature: 'sig', digest: 'D1', expirationEpoch: 7n };
    const sign = vi.spyOn(c, 'sign').mockResolvedValue(signed);
    const executeTransaction = vi
      .spyOn(c.rpc.core, 'executeTransaction')
      .mockResolvedValueOnce({ $kind: 'Transaction', Transaction: okTx } as never)
      .mockResolvedValueOnce({ $kind: 'FailedTransaction', FailedTransaction: failedTx } as never);
    const waitForTransaction = vi.spyOn(c.rpc.core, 'waitForTransaction').mockResolvedValue({} as never);
    const signer = Ed25519Keypair.generate();
    const tx = c.buildCreateProgramTransaction();

    expect(await c.signAndExecute(tx, signer)).toEqual({
      digest: 'D1',
      status: 'success',
      errorMessage: undefined,
      events: [{ type: `${PKG}::credit_account::CreditEarned`, parsedJson: { amount: '1' } }],
    });
    expect(sign).toHaveBeenCalledWith(tx, signer);
    expect(executeTransaction).toHaveBeenCalledWith({
      transaction: signed.bytes,
      signatures: ['sig'],
      include: { effects: true, events: true },
    });
    expect(waitForTransaction).toHaveBeenCalledWith({ digest: 'D1', include: { effects: true, events: true } });

    expect(await c.signAndExecute(tx, signer)).toEqual({
      digest: 'D2',
      status: 'failure',
      errorMessage: 'MoveAbort 7',
      events: [],
    });
  });

  it('waitForTransaction normalizes a transaction this process did not sign', async () => {
    const c = client();
    vi.spyOn(c.rpc.core, 'waitForTransaction')
      .mockResolvedValueOnce({ $kind: 'Transaction', Transaction: okTx } as never)
      .mockResolvedValueOnce({ $kind: 'FailedTransaction', FailedTransaction: failedTx } as never);

    expect((await c.waitForTransaction('D1')).status).toBe('success');
    expect(await c.waitForTransaction('D2')).toMatchObject({ status: 'failure', errorMessage: 'MoveAbort 7' });
  });

  it('listCreditAccountEvents filters by module and strips the event type prefix', async () => {
    const c = client();
    const listEvents = vi.spyOn(c.rpc.core, 'listEvents').mockResolvedValue({
      events: [
        {
          eventType: `${PKG}::credit_account::CreditEarned`,
          sender: '0xs',
          json: { amount: '1' },
          checkpoint: '9',
          transactionDigest: 'D',
          eventIndex: 2,
        },
        {
          eventType: 'Unqualified',
          sender: '0xs',
          json: null,
          checkpoint: null,
          transactionDigest: 'D',
          eventIndex: 3,
        },
      ],
      hasNextPage: true,
      startCursor: 'S',
      endCursor: 'E',
    } as never);

    const page = await c.listCreditAccountEvents({ after: null, limit: 5, order: 'descending' });

    expect(listEvents).toHaveBeenCalledWith({
      filter: { emitModule: `${PKG}::credit_account` },
      after: undefined,
      limit: 5,
      order: 'descending',
    });
    expect(page).toEqual({
      events: [
        {
          name: 'CreditEarned',
          sender: '0xs',
          json: { amount: '1' },
          checkpoint: '9',
          transactionDigest: 'D',
          eventIndex: 2,
        },
        { name: 'Unqualified', sender: '0xs', json: null, checkpoint: null, transactionDigest: 'D', eventIndex: 3 },
      ],
      hasNextPage: true,
      startCursor: 'S',
      endCursor: 'E',
    });
  });
});

describe('chain helpers', () => {
  it('eventField reads the first matching event’s field', () => {
    const result = {
      digest: 'D',
      status: 'success' as const,
      events: [
        { type: '0x1::m::Other', parsedJson: { id: 'x' } },
        { type: '0x1::m::ProgramCreated', parsedJson: { program_id: '0xp' } },
      ],
    };
    expect(eventField(result, 'ProgramCreated', 'program_id')).toBe('0xp');
    expect(eventField(result, 'ProgramCreated', 'missing')).toBeUndefined();
    expect(eventField(result, 'Absent', 'program_id')).toBeUndefined();
  });

  it('signerFromPrivateKey round-trips an ed25519 key and rejects other schemes', () => {
    const keypair = Ed25519Keypair.generate();
    expect(signerFromPrivateKey(keypair.getSecretKey()).toSuiAddress()).toBe(keypair.toSuiAddress());
    expect(() => signerFromPrivateKey(Secp256k1Keypair.generate().getSecretKey())).toThrow(
      /Unsupported key scheme "Secp256k1"/,
    );
  });

  it('operationShardIndex is sha256(key)[0..8] big-endian mod shardCount', () => {
    expect(operationShardIndex(new TextEncoder().encode('op-1'), 2)).toBe(1);
    expect(() => operationShardIndex(new Uint8Array(), 0)).toThrow(/positive integer/);
  });
});

/** Real, fully resolved transaction bytes (no network): fixed gas, one argument-less Move call. */
async function offlineBytes(
  expiration?: Parameters<Transaction['setExpiration']>[0],
): Promise<Uint8Array<ArrayBuffer>> {
  const tx = new Transaction();
  tx.setSender(ID(1));
  tx.setGasPrice(1000);
  tx.setGasBudget(10_000_000);
  tx.setGasPayment([{ objectId: ID(9), version: '1', digest: '11111111111111111111111111111111' }]);
  tx.moveCall({ target: '0x2::clock::timestamp_ms', arguments: [] });
  if (expiration) {
    tx.setExpiration(expiration);
  }
  return new Uint8Array(await tx.build());
}

describe('digest-first submission (OCT-52)', () => {
  it('transactionExpirationEpoch reads Epoch and ValidDuring, and null when the bytes never expire', async () => {
    expect(transactionExpirationEpoch(await offlineBytes())).toBeNull();
    expect(transactionExpirationEpoch(await offlineBytes({ Epoch: 5 }))).toBe(5n);
    const validDuring = {
      minEpoch: '4',
      maxEpoch: '5',
      minTimestamp: null,
      maxTimestamp: null,
      chain: '11111111111111111111111111111111',
      nonce: 1,
    };
    expect(transactionExpirationEpoch(await offlineBytes({ ValidDuring: validDuring }))).toBe(5n);
    expect(
      transactionExpirationEpoch(await offlineBytes({ ValidDuring: { ...validDuring, maxEpoch: null } })),
    ).toBeNull();
    expect(transactionExpirationEpoch(Buffer.from(await offlineBytes({ Epoch: 6 })).toString('base64'))).toBe(6n);
  });

  it('transactionExpirationEpoch reads Validity, the window @mysten/sui 2.39 gives address-balance gas', async () => {
    const validity = {
      minEpoch: '4',
      maxEpoch: '5',
      minTimestamp: null,
      maxTimestamp: null,
      chain: '11111111111111111111111111111111',
      nonce: 1,
      allowedProposers: { epoch: '4', proposers: [1, 2] },
    };
    expect(transactionExpirationEpoch(await offlineBytes({ Validity: validity }))).toBe(5n);
    expect(transactionExpirationEpoch(await offlineBytes({ Validity: { ...validity, maxEpoch: null } }))).toBeNull();
  });

  it('sign keeps an expiration the build already set (address-balance gas), and signs exactly those bytes', async () => {
    const c = client();
    const signer = Ed25519Keypair.generate();
    const bytes = await offlineBytes({ Epoch: 12 });
    const tx = c.buildCreateProgramTransaction();
    const build = vi.spyOn(tx, 'build').mockResolvedValue(bytes);
    const getCurrentSystemState = vi.spyOn(c.rpc.core, 'getCurrentSystemState');

    const signed = await c.sign(tx, signer);

    expect(build).toHaveBeenCalledOnce();
    expect(getCurrentSystemState).not.toHaveBeenCalled();
    expect(tx.getData().sender).toBe(signer.toSuiAddress());
    expect(signed).toMatchObject({
      bytes,
      digest: TransactionDataBuilder.getDigestFromBytes(bytes),
      expirationEpoch: 12n,
    });
    await expect(verifyTransactionSignature(bytes, signed.signature)).resolves.toBeDefined();
  });

  it('sign keeps a Validity window instead of pinning it to an Epoch the chain would reject', async () => {
    const c = client();
    const tx = c.buildCreateProgramTransaction();
    const bytes = await offlineBytes({
      Validity: {
        minEpoch: '1301',
        maxEpoch: '1302',
        minTimestamp: null,
        maxTimestamp: null,
        chain: '11111111111111111111111111111111',
        nonce: 7,
        allowedProposers: { epoch: '1301', proposers: [12, 17] },
      },
    });
    const build = vi.spyOn(tx, 'build').mockResolvedValue(bytes);
    const setExpiration = vi.spyOn(tx, 'setExpiration');

    const signed = await c.sign(tx, Ed25519Keypair.generate());

    expect(build).toHaveBeenCalledOnce();
    expect(setExpiration).not.toHaveBeenCalled();
    expect(signed).toMatchObject({ bytes, expirationEpoch: 1302n });
  });

  it('sign pins a never-expiring build to the current epoch and rebuilds', async () => {
    const c = client();
    const tx = c.buildCreateProgramTransaction();
    const pinned = await offlineBytes({ Epoch: 1261 });
    vi.spyOn(tx, 'build')
      .mockResolvedValueOnce(await offlineBytes())
      .mockResolvedValueOnce(pinned);
    vi.spyOn(c.rpc.core, 'getCurrentSystemState').mockResolvedValue({ systemState: { epoch: '1261' } } as never);
    const setExpiration = vi.spyOn(tx, 'setExpiration');

    const signed = await c.sign(tx, Ed25519Keypair.generate());

    expect(setExpiration).toHaveBeenCalledWith({ Epoch: '1261' });
    expect(signed).toMatchObject({ bytes: pinned, expirationEpoch: 1261n });
  });

  it('findTransaction normalizes a found digest, returns null for an unknown one, and rethrows anything else', async () => {
    const c = client();
    const boom = new Error('UNAVAILABLE');
    const found = { digest: 'D1', status: { success: true }, events: [] };
    vi.spyOn(c.rpc.core, 'getTransaction')
      .mockResolvedValueOnce({ $kind: 'Transaction', Transaction: found } as never)
      .mockRejectedValueOnce(new TransactionError('notFound', 'D404'))
      .mockRejectedValueOnce(boom);

    await expect(c.findTransaction('D1')).resolves.toMatchObject({ digest: 'D1', status: 'success' });
    await expect(c.findTransaction('D404')).resolves.toBeNull();
    await expect(c.findTransaction('D500')).rejects.toBe(boom);
  });

  it('findTransaction names who sent a transaction and who paid its gas', async () => {
    const c = client();
    const read = vi.spyOn(c.rpc.core, 'getTransaction').mockResolvedValueOnce({
      $kind: 'Transaction',
      Transaction: {
        digest: 'D2',
        status: { success: true },
        events: [],
        transaction: { sender: '0xc', gasData: { owner: '0x5' } },
      },
    } as never);
    await expect(c.findTransaction('D2')).resolves.toMatchObject({ sender: '0xc', gasOwner: '0x5' });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ include: expect.objectContaining({ transaction: true }) }),
    );
  });

  it('normalizes a Move abort into a structured moveAbort next to its message', async () => {
    const c = client();
    vi.spyOn(c.rpc.core, 'waitForTransaction').mockResolvedValue({
      $kind: 'FailedTransaction',
      FailedTransaction: {
        digest: 'D3',
        status: {
          success: false,
          error: {
            $kind: 'MoveAbort',
            message: `MoveAbort in 1st command, abort code: 0, in '${PKG}::credit_account::earn'`,
            MoveAbort: { abortCode: '0', location: { package: PKG, module: 'credit_account', functionName: 'earn' } },
          },
        },
        events: [],
      },
    } as never);

    expect(await c.waitForTransaction('D3')).toMatchObject({
      status: 'failure',
      errorMessage: expect.stringMatching(/abort code: 0/),
      moveAbort: { module: 'credit_account', functionName: 'earn', abortCode: '0' },
    });
  });

  it('moveAbortOf reads the abort out of a build-time SimulationError, and nothing else', () => {
    const abort = { abortCode: '0', location: { module: 'credit_account', functionName: 'earn' } };
    const simulated = new SimulationError('Transaction resolution failed', {
      executionError: { $kind: 'MoveAbort', message: 'abort code: 0', MoveAbort: abort } as never,
    });

    expect(moveAbortOf(simulated)).toEqual({ module: 'credit_account', functionName: 'earn', abortCode: '0' });
    expect(moveAbortOf(new SimulationError('network down'))).toBeUndefined();
    expect(moveAbortOf(new Error('abort code: 0'))).toBeUndefined();
  });

  it('creditAccountProgramId reads program_id from the object, null when it does not exist', async () => {
    const c = client();
    const content = CreditAccount.serialize({
      id: ID(1),
      program_id: '0x' + '0'.repeat(62) + 'ab',
      beneficiary: ID(3),
      buckets: [],
      next_bucket_seq: 0,
      non_expiring: 0,
      redemptions: { id: ID(4), size: 0 },
      vouchers: { id: ID(5), size: 0 },
      lifetime_earned: 0,
      lifetime_redeemed: 0,
    }).toBytes();
    const boom = new ObjectError('UNAVAILABLE', 'down', { reason: 'unknown' });
    const getObject = vi
      .spyOn(c.rpc.core, 'getObject')
      .mockResolvedValueOnce({ object: { content } } as never)
      .mockRejectedValueOnce(new ObjectError('notExists', 'gone', { reason: 'notFound' }))
      .mockRejectedValueOnce(boom);

    await expect(c.creditAccountProgramId(ID(1))).resolves.toBe('0x' + '0'.repeat(62) + 'ab');
    expect(getObject).toHaveBeenCalledWith({ objectId: ID(1), include: { content: true } });
    await expect(c.creditAccountProgramId(ID(2))).resolves.toBeNull();
    await expect(c.creditAccountProgramId(ID(5))).rejects.toBe(boom);
  });

  it('budgetShardRemaining reads the remaining points from the object', async () => {
    const c = client();
    const content = BudgetShard.serialize({
      id: ID(1),
      program_id: ID(2),
      shard_index: 0,
      shard_count: 1,
      remaining: 4200,
    }).toBytes();
    vi.spyOn(c.rpc.core, 'getObject').mockResolvedValueOnce({ object: { content } } as never);

    await expect(c.budgetShardRemaining(ID(1))).resolves.toBe(4200n);
  });

  it('currentEpoch reads the system state', async () => {
    const c = client();
    vi.spyOn(c.rpc.core, 'getCurrentSystemState').mockResolvedValue({ systemState: { epoch: '1261' } } as never);
    await expect(c.currentEpoch()).resolves.toBe(1261n);
  });
});
