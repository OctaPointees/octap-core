import { describe, expect, it, vi } from 'vitest';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { operationShardIndex, type OctapChainClient } from '@octap/chain';
import { SuiClientService, selectShards } from '#infra/clients/sui/sui.client.js';
import { programConfigFor } from '../../../helpers/fixtures.js';

const PROGRAM = programConfigFor('org-1');

/** Swaps the lazily-built chain client for a double; the adapter never touches the network. */
function withChainClient(service: SuiClientService, client: Partial<Record<keyof OctapChainClient, unknown>>) {
  (service as unknown as { chainClient: unknown }).chainClient = client;
  return service;
}

const fakeTx = () => ({ setGasBudget: vi.fn() });
const submitted = (events: Array<{ type: string; parsedJson: unknown }> = []) => ({
  digest: 'D1',
  status: 'success' as const,
  events,
});

// Same key/count -> index fixtures as `shard_index_matches_shared_fixture` and
// `budget_shards_are_debited_independently` in contracts/sui/tests/credit_account_tests.move:
// if either side's routing changes, one of the two suites breaks.
const SHARD_INDEX_FIXTURES: Array<[string, number, number]> = [
  ['earn:fixture-shard-key', 7, 4],
  ['op-1', 16, 5],
  ['op-5', 1, 0],
  ['op-1', 2, 1],
  ['op-4', 2, 0],
];

describe('operationShardIndex', () => {
  it('matches the Move side on shared fixtures', () => {
    for (const [key, shardCount, expected] of SHARD_INDEX_FIXTURES) {
      expect(operationShardIndex(Buffer.from(key), shardCount), `${key} mod ${shardCount}`).toBe(expected);
    }
  });

  it.each([0, -1, 1.5])('rejects a non-positive-integer shard count (%d)', (count) => {
    expect(() => operationShardIndex(Buffer.from('op-1'), count)).toThrow(/positive integer/);
  });
});

describe('selectShards', () => {
  const config = { operationShardIds: ['0xop0', '0xop1'], budgetShardIds: ['0xbudget0', '0xbudget1'] };

  it('picks the operation and budget shard at the key-owned index', () => {
    expect(selectShards(config, Buffer.from('op-1'))).toEqual({
      operationShardId: '0xop1',
      budgetShardId: '0xbudget1',
    });
    expect(selectShards(config, Buffer.from('op-4'))).toEqual({
      operationShardId: '0xop0',
      budgetShardId: '0xbudget0',
    });
  });

  it('rejects a program with no shards or mismatched shard counts', () => {
    const key = Buffer.from('op-1');
    expect(() => selectShards({ operationShardIds: [], budgetShardIds: [] }, key)).toThrow(/same non-zero count/);
    expect(() => selectShards({ operationShardIds: ['0xop0'], budgetShardIds: ['0xb0', '0xb1'] }, key)).toThrow(
      /same non-zero count/,
    );
  });
});

describe('SuiClientService', () => {
  it('refuses to build a chain client for a network with no published package', () => {
    vi.stubEnv('SUI_NETWORK', 'mainnet');
    const service = new SuiClientService();
    expect(() => (service as unknown as { client: OctapChainClient }).client).toThrow(
      /No octap package configured for Sui network "mainnet"/,
    );
  });

  it('issuerAddress derives from the issuer signer, and fails loudly without one', async () => {
    vi.stubEnv('SUI_ISSUER_PRIVATE_KEY', '');
    await expect(new SuiClientService().issuerAddress()).rejects.toThrow(
      /Missing signer for the Sui chain adapter: set SUI_ISSUER_KMS_KEY_ID/,
    );

    const keypair = Ed25519Keypair.generate();
    vi.stubEnv('SUI_ISSUER_PRIVATE_KEY', keypair.getSecretKey());
    const service = new SuiClientService();
    expect(await service.issuerAddress()).toBe(keypair.getPublicKey().toSuiAddress());
    expect(await service.issuerAddress()).toBe(keypair.getPublicKey().toSuiAddress());
  });

  it('openAccount opens under the given program and exposes eventField on the result', async () => {
    vi.stubEnv('SUI_ISSUER_PRIVATE_KEY', Ed25519Keypair.generate().getSecretKey());
    const tx = fakeTx();
    const buildOpenAccountTransaction = vi.fn(() => tx);
    const signAndExecute = vi.fn(async () =>
      submitted([{ type: '0xpkg::credit_account::CreditAccountOpened', parsedJson: { account_id: '0xacc' } }]),
    );
    const service = withChainClient(new SuiClientService(), { buildOpenAccountTransaction, signAndExecute });

    const result = await service.openAccount(PROGRAM, '0xbeneficiary');

    expect(buildOpenAccountTransaction).toHaveBeenCalledWith({
      issuerCapId: PROGRAM.issuerCapId,
      programId: PROGRAM.programControlId,
      beneficiary: '0xbeneficiary',
    });
    expect(tx.setGasBudget).toHaveBeenCalledWith(50_000_000);
    expect(signAndExecute).toHaveBeenCalledWith(tx, expect.anything());
    expect(result.eventField('CreditAccountOpened', 'account_id')).toBe('0xacc');
    expect(result.eventField('Nope', 'account_id')).toBeUndefined();
  });

  it('signEarn routes to the key-owned shard pair, encodes the operation key, and only signs', async () => {
    vi.stubEnv('SUI_ISSUER_PRIVATE_KEY', Ed25519Keypair.generate().getSecretKey());
    const tx = fakeTx();
    const buildEarnTransaction = vi.fn(() => tx);
    const signed = { bytes: new Uint8Array([1]), signature: 'sig', digest: 'D-PRE', expirationEpoch: 7n };
    const sign = vi.fn(async () => signed);
    const service = withChainClient(new SuiClientService(), {
      buildEarnTransaction,
      sign,
      signAndExecute: () => expect.fail('signing an earn must not send it'),
    });

    await expect(
      service.signEarn(PROGRAM, {
        accountId: '0xacc',
        purchaseAmount: 10_000,
        campaignMultiplierBps: 20_000,
        campaignId: '7f1c2a4e-0b3d-4c5e-8f6a-1b2c3d4e5f60',
        levelMultiplierBps: 15_000,
        levelId: '2b9d4f6a-8c0e-4a1b-9c3d-5e7f9a1b3c5d',
        operationKey: 'idem-1',
      }),
    ).resolves.toBe(signed);

    expect(buildEarnTransaction).toHaveBeenCalledWith({
      issuerCapId: PROGRAM.issuerCapId,
      programId: PROGRAM.programControlId,
      policyId: PROGRAM.policyVersionId,
      accountId: '0xacc',
      operationShardId: PROGRAM.operationShardIds[0],
      budgetShardId: PROGRAM.budgetShardIds[0],
      purchaseAmount: 10_000,
      campaignMultiplierBps: 20_000,
      // The campaign's and the level's UUIDs as the 16 bytes `credit_account::earn` names on `CreditEarned`.
      campaignId: Uint8Array.from(Buffer.from('7f1c2a4e0b3d4c5e8f6a1b2c3d4e5f60', 'hex')),
      levelMultiplierBps: 15_000,
      levelId: Uint8Array.from(Buffer.from('2b9d4f6a8c0e4a1b9c3d5e7f9a1b3c5d', 'hex')),
      operationKey: new TextEncoder().encode('idem-1'),
    });
    expect(tx.setGasBudget).toHaveBeenCalledWith(50_000_000);
    expect(sign).toHaveBeenCalledWith(tx, expect.anything());
  });

  it('signReverseEarn routes to the shard pair that owns the original key, and only signs', async () => {
    vi.stubEnv('SUI_ISSUER_PRIVATE_KEY', Ed25519Keypair.generate().getSecretKey());
    const tx = fakeTx();
    const buildReverseEarnTransaction = vi.fn(() => tx);
    const signed = { bytes: new Uint8Array([1]), signature: 'sig', digest: 'D-REV', expirationEpoch: 7n };
    const sign = vi.fn(async () => signed);
    const service = withChainClient(new SuiClientService(), { buildReverseEarnTransaction, sign });

    await expect(service.signReverseEarn(PROGRAM, { accountId: '0xacc', operationKey: 'idem-1' })).resolves.toBe(
      signed,
    );
    expect(buildReverseEarnTransaction).toHaveBeenCalledWith({
      issuerCapId: PROGRAM.issuerCapId,
      accountId: '0xacc',
      operationShardId: PROGRAM.operationShardIds[0],
      budgetShardId: PROGRAM.budgetShardIds[0],
      operationKey: new TextEncoder().encode('idem-1'),
    });
    expect(tx.setGasBudget).toHaveBeenCalledWith(50_000_000);
    expect(sign).toHaveBeenCalledWith(tx, expect.anything());
  });

  it('signReverseRedeem encodes the original reference, and only signs', async () => {
    vi.stubEnv('SUI_ISSUER_PRIVATE_KEY', Ed25519Keypair.generate().getSecretKey());
    const tx = fakeTx();
    const buildReverseRedeemTransaction = vi.fn(() => tx);
    const signed = { bytes: new Uint8Array([1]), signature: 'sig', digest: 'D-REV', expirationEpoch: 7n };
    const service = withChainClient(new SuiClientService(), {
      buildReverseRedeemTransaction,
      sign: async () => signed,
    });

    await expect(service.signReverseRedeem(PROGRAM, { accountId: '0xacc', reference: 'tx-1' })).resolves.toBe(signed);
    expect(buildReverseRedeemTransaction).toHaveBeenCalledWith({
      issuerCapId: PROGRAM.issuerCapId,
      accountId: '0xacc',
      reference: new TextEncoder().encode('tx-1'),
    });
  });

  it('execute sends a signed earn and exposes eventField on the result', async () => {
    const signed = { bytes: new Uint8Array([1]), signature: 'sig', digest: 'D1', expirationEpoch: 7n };
    const executeSigned = vi.fn(async () =>
      submitted([{ type: '0xpkg::credit_account::CreditEarned', parsedJson: { amount: '100' } }]),
    );
    const service = withChainClient(new SuiClientService(), { executeSigned });

    const result = await service.execute(signed);

    expect(executeSigned).toHaveBeenCalledWith(signed);
    expect(result.eventField('CreditEarned', 'amount')).toBe('100');
  });

  it('builds a real OctapChainClient lazily, once', () => {
    const service = new SuiClientService();
    const client = (service as unknown as { client: OctapChainClient }).client;
    expect(client).toBeDefined();
    expect((service as unknown as { client: OctapChainClient }).client).toBe(client);
  });
});
