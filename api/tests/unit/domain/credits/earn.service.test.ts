import { describe, expect, it, vi } from 'vitest';
import { EarnService, pointsForPurchase } from '#domain/credits/earn.service.js';
import type { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { OperationPayloadConflictError } from '#infra/db/repositories/operations.repository.js';
import type { IssuanceBudgetService } from '#domain/credits/issuance-budget.service.js';
import type { AwaitingBudgetNotifier } from '#domain/credits/awaiting-budget-notifier.js';
import type { CampaignsRepository } from '#infra/db/repositories/campaigns.repository.js';
import type { LevelBoost, MembershipRepository } from '#infra/db/repositories/membership.repository.js';
import { stub } from '../../../helpers/stub.js';
import { PROGRAMS_REPO, buildLoyaltyTransaction, buildProgramRow, programsRepoFor } from '../../../helpers/fixtures.js';

const request = { organizationEndUserId: 'user-1', purchaseAmount: 100000, idempotencyKey: 'idem-1' };
const budget = stub<IssuanceBudgetService>({ canCover: async () => true });
const NO_CAMPAIGNS = stub<CampaignsRepository>({ find: async () => undefined, findAutoApplied: async () => undefined });
const NO_LEVEL = stub<MembershipRepository>({ findLevelBoost: async () => null, levelBoost: async () => null });
function setup(existing?: ReturnType<typeof buildLoyaltyTransaction>) {
  const recordEarnTransaction = vi.fn(
    async (params: { purchaseAmount: number; estimatedPoints: number; idempotencyKey: string }) => ({
      transaction:
        existing ??
        buildLoyaltyTransaction({
          id: 'tx-1',
          organizationCustomerId: 'user-1',
          purchaseAmount: params.purchaseAmount,
          pointsAmount: params.estimatedPoints,
          status: 'PENDING',
          idempotencyKey: params.idempotencyKey,
        }),
      newBalance: 150,
      isNew: !existing,
    }),
  );
  const repo = stub<CreditsRepository>({
    findMemberOrganizationId: async () => 'org-1',
    findTransactionByIdempotency: async () => existing,
    recordEarnTransaction,
  });
  return {
    service: new EarnService(repo, PROGRAMS_REPO, budget, NO_CAMPAIGNS, NO_LEVEL),
    repo,
    recordEarnTransaction,
  };
}
describe('EarnService', () => {
  it('reports a 100000 purchase as 1000 estimated points, never as confirmed points', async () => {
    const { service, recordEarnTransaction } = setup();
    expect(await service.executeEarn('org-1', request)).toEqual({
      transactionId: 'tx-1',
      organizationEndUserId: 'user-1',
      purchaseAmount: 100000,
      estimatedPoints: 1000,
      pointsEarned: null,
      newBalance: 150,
      status: 'PENDING',
      idempotencyKey: 'idem-1',
      multiplierBps: 10_000,
      level: null,
    });
    expect(recordEarnTransaction).toHaveBeenCalledWith({
      ...request,
      organizationId: 'org-1',
      estimatedPoints: 1000,
      pointValueVnd: 1,
      receiptReference: undefined,
      metadata: undefined,
      campaignId: undefined,
      campaignMultiplierBps: 10_000,
      multiplierBps: 10_000,
      awaitingBudget: false,
      gate: expect.any(Function),
    });
  });
  it('rounds down using integer arithmetic', async () => {
    expect((await setup().service.executeEarn('org-1', { ...request, purchaseAmount: 199 })).estimatedPoints).toBe(1);
  });
  it('replays confirmed state with the actual chain points', async () => {
    const { service } = setup(
      buildLoyaltyTransaction({ purchaseAmount: 100000, pointsAmount: 900, idempotencyKey: 'idem-1' }),
    );
    expect(await service.executeEarn('org-1', request)).toMatchObject({
      pointsEarned: 900,
      estimatedPoints: null,
      purchaseAmount: 100000,
    });
  });
  it('lets a retry through even when the program no longer accepts new earns', async () => {
    const { repo } = setup(buildLoyaltyTransaction({ purchaseAmount: 100000, pointsAmount: 900 }));
    const service = new EarnService(repo, programsRepoFor({}), budget, NO_CAMPAIGNS, NO_LEVEL);
    await expect(service.executeEarn('org-1', request)).resolves.toMatchObject({ pointsEarned: 900 });
  });
  it('maps a changed request under a used key to 409', async () => {
    const { repo, recordEarnTransaction } = setup();
    recordEarnTransaction.mockRejectedValueOnce(new OperationPayloadConflictError('idem-1'));
    const service = new EarnService(repo, PROGRAMS_REPO, budget, NO_CAMPAIGNS, NO_LEVEL);
    await expect(service.executeEarn('org-1', request)).rejects.toMatchObject({ status: 409 });
  });
  it('accepts an earn the budget cannot cover as waiting for budget, and tells the Owners', async () => {
    const { repo, recordEarnTransaction } = setup();
    recordEarnTransaction.mockImplementationOnce((async (params: { idempotencyKey: string }) => ({
      transaction: buildLoyaltyTransaction({
        id: 'tx-1',
        organizationCustomerId: 'user-1',
        purchaseAmount: 100000,
        pointsAmount: 1000,
        status: 'AWAITING_BUDGET',
        idempotencyKey: params.idempotencyKey,
      }),
      newBalance: 150,
      isNew: true,
    })) as never);
    const startedWaiting = vi.fn(async () => {});
    const service = new EarnService(
      repo,
      PROGRAMS_REPO,
      stub<IssuanceBudgetService>({ canCover: async () => false }),
      NO_CAMPAIGNS,
      NO_LEVEL,
      stub<AwaitingBudgetNotifier>({ startedWaiting }),
    );
    await expect(service.executeEarn('org-1', request)).resolves.toMatchObject({
      status: 'AWAITING_BUDGET',
      estimatedPoints: 1000,
      pointsEarned: null,
    });
    expect(recordEarnTransaction).toHaveBeenCalledWith(expect.objectContaining({ awaitingBudget: true }));
    expect(startedWaiting).toHaveBeenCalledWith('org-1');
  });
  it('records a purchase too small to earn a point as a 0-point earn, never sent to the chain', async () => {
    const { repo, recordEarnTransaction } = setup();
    const recordNoPointsEarn = vi.fn(async (params: { purchaseAmount: number; idempotencyKey: string }) => ({
      transaction: buildLoyaltyTransaction({
        id: 'tx-0',
        organizationCustomerId: 'user-1',
        purchaseAmount: params.purchaseAmount,
        pointsAmount: 0,
        status: 'CONFIRMED',
        idempotencyKey: params.idempotencyKey,
      }),
      newBalance: 150,
    }));
    repo.recordNoPointsEarn = recordNoPointsEarn;
    const service = new EarnService(repo, PROGRAMS_REPO, budget, NO_CAMPAIGNS, NO_LEVEL);
    expect(await service.executeEarn('org-1', { ...request, purchaseAmount: 99 })).toMatchObject({
      transactionId: 'tx-0',
      status: 'CONFIRMED',
      pointsEarned: 0,
      estimatedPoints: null,
      newBalance: 150,
    });
    expect(recordNoPointsEarn).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', purchaseAmount: 99, multiplierBps: 10_000 }),
    );
    expect(recordEarnTransaction).not.toHaveBeenCalled();
  });
  it('replays a 0-point earn without accepting a chain command', async () => {
    const zero = buildLoyaltyTransaction({ purchaseAmount: 99, pointsAmount: 0, idempotencyKey: 'idem-1' });
    const { repo, recordEarnTransaction } = setup(zero);
    repo.recordNoPointsEarn = vi.fn(async () => ({ transaction: zero, newBalance: 7 }));
    const service = new EarnService(repo, PROGRAMS_REPO, budget, NO_CAMPAIGNS, NO_LEVEL);
    expect(await service.executeEarn('org-1', { ...request, purchaseAmount: 99 })).toMatchObject({
      pointsEarned: 0,
      newBalance: 7,
    });
    expect(recordEarnTransaction).not.toHaveBeenCalled();
  });
  it('counts the purchase in whole point-values and fixes the point value at acceptance', async () => {
    const { repo, recordEarnTransaction } = setup();
    const programs = programsRepoFor({ 'org-1': buildProgramRow('org-1', { earnBps: 10, pointValueVnd: 1000 }) });
    const service = new EarnService(repo, programs, budget, NO_CAMPAIGNS, NO_LEVEL);
    // 0.1% back at 1 point = 1,000 ₫: 2,500,999 ₫ is 2,500 whole point-values, so 2 points (2,000 ₫ off).
    expect((await service.executeEarn('org-1', { ...request, purchaseAmount: 2_500_999 })).estimatedPoints).toBe(2);
    expect(recordEarnTransaction).toHaveBeenCalledWith(expect.objectContaining({ pointValueVnd: 1000 }));
  });
  it.each([0, -5, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects an invalid purchase %s',
    async (purchaseAmount) => {
      await expect(setup().service.executeEarn('org-1', { ...request, purchaseAmount })).rejects.toMatchObject({
        status: 400,
      });
    },
  );
  it('rejects a foreign member', async () => {
    const { repo } = setup();
    repo.findMemberOrganizationId = async () => 'org-2';
    await expect(
      new EarnService(repo, PROGRAMS_REPO, budget, NO_CAMPAIGNS, NO_LEVEL).executeEarn('org-1', request),
    ).rejects.toMatchObject({
      status: 404,
    });
  });
  it('rejects an unprovisioned program before reserving points', async () => {
    const { repo, recordEarnTransaction } = setup();
    await expect(
      new EarnService(repo, programsRepoFor({}), budget, NO_CAMPAIGNS, NO_LEVEL).executeEarn('org-1', request),
    ).rejects.toMatchObject({ status: 422 });
    expect(recordEarnTransaction).not.toHaveBeenCalled();
  });
});

describe('EarnService campaigns (OCT-340)', () => {
  const CAMPAIGN_ID = '7f1c2a4e-0b3d-4c5e-8f6a-1b2c3d4e5f60';
  const NOW = Date.now();
  const campaign = (overrides: Record<string, unknown> = {}) => ({
    id: CAMPAIGN_ID,
    organizationId: 'org-1',
    status: 'ACTIVE',
    startsAt: new Date(NOW - 60_000),
    endsAt: new Date(NOW + 60_000),
    multiplierBps: 20_000,
    ...overrides,
  });
  const withCampaign = (row: unknown, locked: unknown = row, auto: unknown = undefined) => {
    const recordEarnTransaction = vi.fn(
      async (params: { estimatedPoints: number; idempotencyKey: string; gate?: (tx: never) => Promise<unknown> }) => {
        // As the repository does, inside the earn's transaction.
        await params.gate?.('tx' as never);
        return {
          transaction: buildLoyaltyTransaction({
            id: 'tx-1',
            organizationCustomerId: 'user-1',
            pointsAmount: params.estimatedPoints,
            status: 'PENDING',
            idempotencyKey: params.idempotencyKey,
          }),
          newBalance: 0,
          isNew: true,
        };
      },
    );
    const find = vi.fn(async () => row);
    const findLocked = vi.fn(async () => locked);
    const findAutoApplied = vi.fn(async () => auto);
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      findTransactionByIdempotency: async () => undefined,
      recordEarnTransaction,
    });
    return {
      service: new EarnService(
        repo,
        PROGRAMS_REPO,
        budget,
        stub<CampaignsRepository>({ find, findLocked, findAutoApplied }),
        NO_LEVEL,
      ),
      recordEarnTransaction,
      find,
      findLocked,
      findAutoApplied,
    };
  };

  it('boosts the estimate by the multiplier and records the campaign and multiplier for the chain', async () => {
    const { service, recordEarnTransaction, find } = withCampaign(campaign());
    const response = await service.executeEarn('org-1', { ...request, campaignId: CAMPAIGN_ID });
    // 100000 at 100 bps is 1000; at 2x, 2000.
    expect(response.estimatedPoints).toBe(2000);
    expect(find).toHaveBeenCalledWith('org-1', CAMPAIGN_ID);
    expect(recordEarnTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ campaignId: CAMPAIGN_ID, multiplierBps: 20_000, estimatedPoints: 2000 }),
    );
  });

  it('checks the campaign again under its lock inside the earn, refusing one paused in between', async () => {
    const { service, findLocked } = withCampaign(campaign(), campaign({ status: 'PAUSED' }));
    await expect(service.executeEarn('org-1', { ...request, campaignId: CAMPAIGN_ID })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/is PAUSED, not ACTIVE/),
    });
    expect(findLocked).toHaveBeenCalledWith('tx', 'org-1', CAMPAIGN_ID);
  });

  it.each([
    ['omitted', {}],
    ['null', { campaignId: null }],
    ['null, preferAutoApply false', { campaignId: null, preferAutoApply: false }],
  ])('is an ordinary 1x earn with campaignId %s, even while one applies on its own', async (_label, choice) => {
    const auto = campaign({ autoApply: true, multiplierBps: 30_000 });
    const { service, recordEarnTransaction, find, findLocked, findAutoApplied } = withCampaign(campaign(), auto, auto);
    await service.executeEarn('org-1', { ...request, ...choice });
    expect(findAutoApplied).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
    expect(findLocked).not.toHaveBeenCalled();
    expect(recordEarnTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ campaignId: undefined, multiplierBps: 10_000, estimatedPoints: 1000 }),
    );
    expect(recordEarnTransaction.mock.calls[0][0]).not.toHaveProperty('autoCampaignId');
    expect(recordEarnTransaction.mock.calls[0][0]).not.toHaveProperty('preferAutoApply');
  });

  it('applies the one applying on its own to an earn asking for it, recording that it asked', async () => {
    const auto = campaign({ autoApply: true, multiplierBps: 30_000 });
    const { service, recordEarnTransaction, findAutoApplied } = withCampaign(undefined, auto, auto);
    const response = await service.executeEarn('org-1', { ...request, preferAutoApply: true });
    expect(response.estimatedPoints).toBe(3000);
    expect(findAutoApplied).toHaveBeenCalledWith('org-1', expect.any(Date));
    expect(recordEarnTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        campaignId: undefined,
        preferAutoApply: true,
        autoCampaignId: CAMPAIGN_ID,
        multiplierBps: 30_000,
      }),
    );
  });

  it('prefers the one applying on its own to the named one, even a higher one', async () => {
    const NAMED = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
    const auto = campaign({ autoApply: true, multiplierBps: 15_000 });
    const { service, recordEarnTransaction, find } = withCampaign(
      campaign({ id: NAMED, multiplierBps: 50_000 }),
      auto,
      auto,
    );
    const response = await service.executeEarn('org-1', { ...request, campaignId: NAMED, preferAutoApply: true });
    expect(response.estimatedPoints).toBe(1500);
    expect(find).not.toHaveBeenCalled();
    expect(recordEarnTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ campaignId: NAMED, autoCampaignId: CAMPAIGN_ID, multiplierBps: 15_000 }),
    );
  });

  it('falls back to the named campaign when none applies on its own', async () => {
    const { service, recordEarnTransaction, find, findAutoApplied } = withCampaign(campaign());
    const response = await service.executeEarn('org-1', { ...request, campaignId: CAMPAIGN_ID, preferAutoApply: true });
    expect(findAutoApplied).toHaveBeenCalled();
    expect(find).toHaveBeenCalledWith('org-1', CAMPAIGN_ID);
    expect(response.estimatedPoints).toBe(2000);
    expect(recordEarnTransaction.mock.calls[0][0]).not.toHaveProperty('autoCampaignId');
  });

  it('is 1x when it asks for one applying on its own, none is, and it names none', async () => {
    const { service, recordEarnTransaction } = withCampaign(undefined);
    const response = await service.executeEarn('org-1', { ...request, campaignId: null, preferAutoApply: true });
    expect(response.estimatedPoints).toBe(1000);
    expect(recordEarnTransaction).toHaveBeenCalledWith(expect.objectContaining({ multiplierBps: 10_000 }));
  });

  it('rejects a preferAutoApply that is not true or false with a 400', async () => {
    const { service } = withCampaign(campaign());
    await expect(
      service.executeEarn('org-1', { ...request, preferAutoApply: 'yes' as unknown as boolean }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/preferAutoApply must be true or false/) });
  });

  // The store asked for the one applying on its own, so it must never get a 422 about it: a 409 says try
  // again, and the retry gets whatever applies then.
  it.each([
    ['stopped applying on its own', { autoApply: false }],
    ['was paused', { status: 'PAUSED' }],
    ['was ended', { status: 'ENDED' }],
    ['reached its end', { startsAt: new Date(NOW - 120_000), endsAt: new Date(NOW - 60_000) }],
  ])('asks to retry (409) an auto-applied earn whose campaign %s in between', async (_label, change) => {
    const auto = campaign({ autoApply: true });
    const { service } = withCampaign(undefined, { ...auto, ...change }, auto);
    await expect(service.executeEarn('org-1', { ...request, preferAutoApply: true })).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/applied on its own changed while earning; try again/),
    });
  });

  it('asks to retry (409) an auto-applied earn whose campaign is gone under the lock', async () => {
    const auto = campaign({ autoApply: true });
    const { service } = withCampaign(undefined, undefined, auto);
    await expect(service.executeEarn('org-1', { ...request, preferAutoApply: true })).rejects.toMatchObject({
      status: 409,
    });
  });

  it.each([
    ['another organization (not found)', undefined, /not found for this organization/],
    ['a DRAFT', campaign({ status: 'DRAFT' }), /is DRAFT, not ACTIVE/],
    ['a PAUSED', campaign({ status: 'PAUSED' }), /is PAUSED, not ACTIVE/],
    ['one not started', campaign({ startsAt: new Date(NOW + 60_000), endsAt: new Date(NOW + 120_000) }), /starts at/],
    ['one already over', campaign({ startsAt: new Date(NOW - 120_000), endsAt: new Date(NOW - 60_000) }), /ended at/],
    ['a vouchers-only one', campaign({ multiplierBps: null }), /boosts no earn/],
  ])('refuses %s with a 422, never falling back to the base rate', async (_label, row, message) => {
    const { service, recordEarnTransaction } = withCampaign(row);
    await expect(service.executeEarn('org-1', { ...request, campaignId: CAMPAIGN_ID })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(message),
    });
    expect(recordEarnTransaction).not.toHaveBeenCalled();
  });

  it('rejects a campaignId that is not an id with a 400', async () => {
    const { service } = withCampaign(campaign());
    await expect(service.executeEarn('org-1', { ...request, campaignId: 'weekend' })).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('EarnService membership level extra points (OCT-411)', () => {
  const CAMPAIGN_ID = '7f1c2a4e-0b3d-4c5e-8f6a-1b2c3d4e5f60';
  const GOLD: LevelBoost = { levelId: '2b9d4f6a-8c0e-4a1b-9c3d-5e7f9a1b3c5d', name: 'Gold', multiplierBps: 15_000 };
  const NOW = Date.now();
  const campaignRow = (multiplierBps: number) => ({
    id: CAMPAIGN_ID,
    organizationId: 'org-1',
    status: 'ACTIVE',
    startsAt: new Date(NOW - 60_000),
    endsAt: new Date(NOW + 60_000),
    multiplierBps,
  });
  function withLevel(
    level: LevelBoost | null,
    options: { inside?: LevelBoost | null; campaign?: number; canCover?: () => Promise<boolean> } = {},
  ) {
    const recordEarnTransaction = vi.fn(
      async (params: { estimatedPoints: number; idempotencyKey: string; gate?: (tx: never) => Promise<unknown> }) => {
        await params.gate?.('tx' as never);
        return {
          transaction: buildLoyaltyTransaction({
            id: 'tx-1',
            pointsAmount: params.estimatedPoints,
            status: 'PENDING',
            idempotencyKey: params.idempotencyKey,
          }),
          newBalance: 0,
          isNew: true,
        };
      },
    );
    const findLevelBoost = vi.fn(async () => level);
    const levelBoost = vi.fn(async () => (options.inside === undefined ? level : options.inside));
    const canCover = vi.fn(options.canCover ?? (async () => true));
    const row = options.campaign ? campaignRow(options.campaign) : undefined;
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      findTransactionByIdempotency: async () => undefined,
      recordEarnTransaction,
    });
    const service = new EarnService(
      repo,
      PROGRAMS_REPO,
      stub<IssuanceBudgetService>({ canCover }),
      stub<CampaignsRepository>({
        find: async () => row,
        findLocked: async () => row,
        findAutoApplied: async () => undefined,
      }),
      stub<MembershipRepository>({ findLevelBoost, levelBoost }),
    );
    return { service, recordEarnTransaction, findLevelBoost, levelBoost, canCover };
  }

  it("boosts an earn by the customer's level and records the level", async () => {
    const { service, recordEarnTransaction, findLevelBoost } = withLevel(GOLD);
    // 100000 at 100 bps is 1000; at Gold's 1.5x, 1500.
    expect((await service.executeEarn('org-1', request)).estimatedPoints).toBe(1500);
    expect(findLevelBoost).toHaveBeenCalledWith('org-1', 'user-1');
    expect(recordEarnTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        campaignMultiplierBps: 10_000,
        multiplierBps: 15_000,
        level: GOLD,
        estimatedPoints: 1500,
        // Of 1500, the 500 above the base 1000 came only from the level: they won't count toward the next one.
        levelBonusPoints: 500,
      }),
    );
  });

  it("adds the level's extra to a campaign's: 1.5x and 2x give 2.5x", async () => {
    const { service, recordEarnTransaction } = withLevel(GOLD, { campaign: 20_000 });
    expect((await service.executeEarn('org-1', { ...request, campaignId: CAMPAIGN_ID })).estimatedPoints).toBe(2500);
    expect(recordEarnTransaction).toHaveBeenCalledWith(
      // 2500 in all; the campaign alone gives 2000, so the level's share is 500.
      expect.objectContaining({
        campaignMultiplierBps: 20_000,
        multiplierBps: 25_000,
        level: GOLD,
        levelBonusPoints: 500,
      }),
    );
  });

  it('caps the two boosts together at 10x', async () => {
    const { service } = withLevel({ ...GOLD, multiplierBps: 50_000 }, { campaign: 80_000 });
    expect((await service.executeEarn('org-1', { ...request, campaignId: CAMPAIGN_ID })).estimatedPoints).toBe(10_000);
  });

  it('checks the budget against the boosted points', async () => {
    const { service, canCover, recordEarnTransaction } = withLevel(GOLD, { canCover: async () => false });
    await service.executeEarn('org-1', request);
    expect(canCover).toHaveBeenCalledWith(expect.anything(), 'idem-1', 1500, 'org-1');
    expect(recordEarnTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ estimatedPoints: 1500, awaitingBudget: true }),
    );
  });

  it('refuses an earn whose level changed while it was accepted (409), so a retry gets the new level', async () => {
    const { service, levelBoost } = withLevel(GOLD, { inside: { ...GOLD, multiplierBps: 20_000 } });
    await expect(service.executeEarn('org-1', request)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/level changed/),
    });
    expect(levelBoost).toHaveBeenCalledWith('tx', 'org-1', 'user-1');
  });

  it('gives a retry the points it was accepted with, without reading the level again', async () => {
    const accepted = buildLoyaltyTransaction({
      purchaseAmount: 100000,
      pointsAmount: 1500,
      idempotencyKey: 'idem-1',
      multiplierBps: 15_000,
      levelId: GOLD.levelId,
      levelName: 'Gold',
      levelMultiplierBps: 15_000,
    });
    const findLevelBoost = vi.fn(async () => ({ ...GOLD, multiplierBps: 30_000 }));
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      findTransactionByIdempotency: async () => accepted,
      recordEarnTransaction: async () => ({ transaction: accepted, newBalance: 1500, isNew: false }),
    });
    const service = new EarnService(
      repo,
      PROGRAMS_REPO,
      budget,
      NO_CAMPAIGNS,
      stub<MembershipRepository>({ findLevelBoost, levelBoost: findLevelBoost }),
    );
    expect(await service.executeEarn('org-1', request)).toMatchObject({
      pointsEarned: 1500,
      multiplierBps: 15_000,
      level: { id: GOLD.levelId, name: 'Gold', multiplierBps: 15_000 },
    });
    expect(findLevelBoost).not.toHaveBeenCalled();
  });
});

describe('pointsForPurchase multiplier', () => {
  it('floors once over purchase x rate x multiplier, as credit_account::earn does', () => {
    // 150 * 1% * 2.5x = 3.75 -> 3 (not floor(1.5) * 2.5 = 2).
    expect(pointsForPurchase(150, 100, 25_000)).toBe(3);
    expect(pointsForPurchase(10_000, 100, 100_000)).toBe(1000);
    expect(pointsForPurchase(10_000, 100)).toBe(100);
  });
});
