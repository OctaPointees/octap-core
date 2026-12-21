import { Injectable, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { OperationPayloadConflictError } from '#infra/db/repositories/operations.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { requireProgramConfig } from '../programs/program-config.js';
import { pointsForPurchaseAmount, type EarnPointsRequest, type EarnPointsResponse } from '@octap/contracts';
import { IssuanceBudgetService } from './issuance-budget.service.js';
import { mapMemberEligibilityError } from './member-eligibility-error.js';
import { BASE_MULTIPLIER_BPS, campaignBoost, combinedMultiplierBps } from './campaign-boost.js';
import { CampaignsRepository } from '#infra/db/repositories/campaigns.repository.js';
import { MembershipRepository, type LevelBoost } from '#infra/db/repositories/membership.repository.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { AwaitingBudgetNotifier } from './awaiting-budget-notifier.js';

type LoyaltyTransaction = Awaited<ReturnType<CreditsRepository['recordEarnTransaction']>>['transaction'];

function toEarnResponse(transaction: LoyaltyTransaction, newBalance: number): EarnPointsResponse {
  return {
    transactionId: transaction.id,
    organizationEndUserId: transaction.organizationCustomerId,
    purchaseAmount: transaction.purchaseAmount,
    // Waiting for budget: fixed at acceptance, credited once a top-up covers them.
    estimatedPoints:
      transaction.status === 'PENDING' || transaction.status === 'AWAITING_BUDGET' ? transaction.pointsAmount : null,
    pointsEarned:
      transaction.status === 'CONFIRMED' || transaction.status === 'REVERSED' ? transaction.pointsAmount : null,
    newBalance,
    status: transaction.status,
    idempotencyKey: transaction.idempotencyKey,
    multiplierBps: transaction.multiplierBps,
    level:
      transaction.levelId === null
        ? null
        : { id: transaction.levelId, name: transaction.levelName!, multiplierBps: transaction.levelMultiplierBps! },
  };
}

const sameLevel = (a: LevelBoost | null, b: LevelBoost | null) =>
  a?.levelId === b?.levelId && a?.multiplierBps === b?.multiplierBps;

/**
 * `floor(floor(purchaseAmount / pointValueVnd) * earnBps * multiplierBps / 10^8)` with integer
 * arithmetic: the purchase counted in whole point-values (what the chain-submit worker sends as
 * `purchase_amount`), then one floor over the whole product, as `credit_account::earn` computes it
 * on-chain. `multiplierBps` is the boost (campaign and level), 10000 for an ordinary earn. 0 when the
 * purchase is too small to earn a whole point: the caller records that without the chain, which would
 * abort. Throws 400 when it leaves the safe-integer range. Shared with the sandbox (OCT-297), so a
 * sandbox earn credits exactly what a live one would.
 */
export function pointsForPurchase(
  purchaseAmount: number,
  earnBps: number,
  multiplierBps: number = BASE_MULTIPLIER_BPS,
  pointValueVnd = 1,
): number {
  if (!Number.isSafeInteger(purchaseAmount) || purchaseAmount <= 0) {
    throw new BadRequestException('Purchase amount must be a safe integer greater than zero');
  }
  const estimate = BigInt(pointsForPurchaseAmount(purchaseAmount, earnBps, pointValueVnd, multiplierBps));
  if (estimate > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BadRequestException('Estimated points exceed safe integer range');
  }
  return Number(estimate);
}

@Injectable()
export class EarnService {
  constructor(
    private readonly creditsRepo: CreditsRepository,
    private readonly programsRepo: ProgramsRepository,
    private readonly issuanceBudget: IssuanceBudgetService,
    private readonly campaigns: CampaignsRepository,
    private readonly membership: MembershipRepository,
    private readonly awaitingBudget?: AwaitingBudgetNotifier,
  ) {}

  async executeEarn(organizationId: string, request: EarnPointsRequest): Promise<EarnPointsResponse> {
    if (!Number.isSafeInteger(request.purchaseAmount) || request.purchaseAmount <= 0) {
      throw new BadRequestException('Purchase amount must be a safe integer greater than zero');
    }

    const memberOrgId = await this.creditsRepo.findMemberOrganizationId(request.organizationEndUserId);
    if (memberOrgId !== organizationId) {
      throw new NotFoundException(`Member ${request.organizationEndUserId} was not found for this organization`);
    }

    // A retry under an accepted key skips the gates (the campaign's too): it only reports the existing
    // earn. A different `campaignId` or `preferAutoApply` under the same key is still a conflict, from
    // the payload hash.
    const accepted = await this.creditsRepo.findTransactionByIdempotency(organizationId, request.idempotencyKey);
    // A purchase that earned no points has no command to replay: report it again, or refuse a changed one.
    if (accepted?.transactionType === 'EARN' && accepted.pointsAmount === 0) {
      const { transaction, newBalance } = await this.recordNoPoints(organizationId, request, null);
      return toEarnResponse(transaction, newBalance);
    }
    const boost = accepted ? null : await campaignBoost(this.campaigns, organizationId, request);
    // The customer's level's extra points (OCT-411), at the moment the earn is accepted. A retry skips it
    // with the other gates, so it gets the same points even after the level changed.
    const level = accepted ? null : await this.membership.findLevelBoost(organizationId, request.organizationEndUserId);
    const multiplierBps = boost
      ? combinedMultiplierBps(boost.multiplierBps, level?.multiplierBps ?? BASE_MULTIPLIER_BPS)
      : BASE_MULTIPLIER_BPS;
    const campaignMultiplierBps = boost?.multiplierBps ?? BASE_MULTIPLIER_BPS;
    const { estimatedPoints, levelBonusPoints, pointValueVnd, covered } = boost
      ? await this.estimatePoints(organizationId, request.purchaseAmount, request.idempotencyKey, {
          multiplierBps,
          campaignMultiplierBps,
        })
      : { estimatedPoints: accepted!.pointsAmount, levelBonusPoints: 0, pointValueVnd: undefined, covered: true };

    if (estimatedPoints === 0) {
      const { transaction, newBalance } = await this.recordNoPoints(organizationId, request, {
        campaignMultiplierBps,
        autoCampaignId: boost?.autoApplied ? boost.campaignId! : undefined,
        level,
      });
      return toEarnResponse(transaction, newBalance);
    }

    const { transaction, newBalance, isNew } = await this.creditsRepo
      .recordEarnTransaction({
        organizationId,
        organizationEndUserId: request.organizationEndUserId,
        purchaseAmount: request.purchaseAmount,
        estimatedPoints,
        // Fixed at acceptance with the points: the worker sends the chain the purchase in these units.
        ...(pointValueVnd !== undefined ? { pointValueVnd } : {}),
        idempotencyKey: request.idempotencyKey,
        receiptReference: request.receiptReference,
        metadata: request.metadata,
        // The request's own value, so a replay that changed it conflicts; the boost is new work's.
        campaignId: typeof request.campaignId === 'string' ? request.campaignId : undefined,
        ...(request.preferAutoApply === true ? { preferAutoApply: true } : {}),
        ...(boost?.autoApplied ? { autoCampaignId: boost.campaignId! } : {}),
        campaignMultiplierBps,
        multiplierBps,
        ...(level ? { level, levelBonusPoints } : {}),
        // The budget can't cover it now: it waits for a top-up instead of being refused (never sent short).
        awaitingBudget: !covered,
        // The checks above ran outside the earn's transaction: an Owner could pause, end or edit the
        // campaign, or change the customer's level, in between. Checking again inside closes that window.
        // An approved campaign's multiplier can't change, so its status, end and auto-apply are all that
        // can have moved. A level that changed refuses the earn (409), and a retry gets the new level.
        gate: async (tx: DrizzleDb) => {
          if (boost?.campaignId) {
            const locked = await this.campaigns.findLocked(tx, organizationId, boost.campaignId);
            const check = campaignBoost(
              { find: async () => locked, findAutoApplied: async () => undefined },
              organizationId,
              { campaignId: boost.campaignId },
            );
            if (!boost.autoApplied) await check;
            // The store asked for the one applying on its own, not for this one, so one that ended, was
            // paused or stopped applying on its own in between is never a 422 about it: the earn is
            // retried (409), and the retry gets whatever applies then, or what it named.
            else if (
              !(await check.then(
                () => locked!.autoApply,
                () => false,
              ))
            )
              throw new ConflictException('The campaign applied on its own changed while earning; try again');
          }
          if (!sameLevel(level, await this.membership.levelBoost(tx, organizationId, request.organizationEndUserId)))
            throw new ConflictException("The customer's membership level changed while earning; try again");
        },
      })
      .catch((error: unknown) => {
        if (error instanceof OperationPayloadConflictError) throw new ConflictException(error.message);
        throw mapMemberEligibilityError(error);
      });

    if (isNew && transaction.status === 'AWAITING_BUDGET') await this.awaitingBudget?.startedWaiting(organizationId);
    return toEarnResponse(transaction, newBalance);
  }

  /** A purchase too small for a whole point: CONFIRMED at 0 points, never sent to the chain. */
  private async recordNoPoints(
    organizationId: string,
    request: EarnPointsRequest,
    boost: { campaignMultiplierBps: number; autoCampaignId?: string; level: LevelBoost | null } | null,
  ): Promise<{ transaction: LoyaltyTransaction; newBalance: number }> {
    return this.creditsRepo
      .recordNoPointsEarn({
        organizationId,
        organizationEndUserId: request.organizationEndUserId,
        purchaseAmount: request.purchaseAmount,
        idempotencyKey: request.idempotencyKey,
        receiptReference: request.receiptReference,
        metadata: request.metadata,
        campaignId: typeof request.campaignId === 'string' ? request.campaignId : undefined,
        ...(request.preferAutoApply === true ? { preferAutoApply: true } : {}),
        ...(boost?.autoCampaignId ? { autoCampaignId: boost.autoCampaignId } : {}),
        ...(boost
          ? {
              multiplierBps: combinedMultiplierBps(
                boost.campaignMultiplierBps,
                boost.level?.multiplierBps ?? BASE_MULTIPLIER_BPS,
              ),
              ...(boost.level
                ? {
                    level: {
                      levelId: boost.level.levelId,
                      name: boost.level.name,
                      multiplierBps: boost.level.multiplierBps,
                    },
                  }
                : {}),
            }
          : {}),
      })
      .catch((error: unknown) => {
        if (error instanceof OperationPayloadConflictError) throw new ConflictException(error.message);
        throw mapMemberEligibilityError(error);
      });
  }

  /**
   * The points, how many of them only the level gave (the total less what the campaign alone would
   * give), and whether the budget covers them now. One it doesn't is accepted to wait for a top-up.
   */
  private async estimatePoints(
    organizationId: string,
    purchaseAmount: number,
    idempotencyKey: string,
    { multiplierBps, campaignMultiplierBps }: { multiplierBps: number; campaignMultiplierBps: number },
  ): Promise<{ estimatedPoints: number; levelBonusPoints: number; pointValueVnd: number; covered: boolean }> {
    const program = await requireProgramConfig(this.programsRepo, organizationId);
    const estimatedPoints = pointsForPurchase(purchaseAmount, program.earnBps, multiplierBps, program.pointValueVnd);
    if (estimatedPoints === 0)
      return { estimatedPoints, levelBonusPoints: 0, pointValueVnd: program.pointValueVnd, covered: true };
    // Budget never goes negative: an earn the budget can't cover waits for a top-up (`AWAITING_BUDGET`).
    const covered = await this.issuanceBudget.canCover(program, idempotencyKey, estimatedPoints, organizationId);
    // Not `pointsForPurchase`: without the level, a small purchase may round to 0 points, which is fine here.
    const withoutLevel = pointsForPurchaseAmount(
      purchaseAmount,
      program.earnBps,
      program.pointValueVnd,
      campaignMultiplierBps,
    );
    return {
      estimatedPoints,
      levelBonusPoints: estimatedPoints - withoutLevel,
      pointValueVnd: program.pointValueVnd,
      covered,
    };
  }
}
