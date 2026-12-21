import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { UUID_PATTERN } from '#infra/db/repositories/console-access.js';
import type { CampaignsRepository } from '#infra/db/repositories/campaigns.repository.js';

/** `multiplier_bps` of an ordinary earn (1x), as `credit_account::earn` takes it. */
export const BASE_MULTIPLIER_BPS = 10_000;
/** The most one earn may be boosted (10x), whatever boosts it. */
export const MAX_MULTIPLIER_BPS = 100_000;

/**
 * The whole boost of an earn a campaign and a membership level both boost (OCT-411): their extras are
 * added to 1x, and the total is capped at 10x. 1.5x and 2x give 2.5x. Matches
 * `credit_account::combined_multiplier_bps` on-chain, so Core's estimate is the chain's amount.
 */
export function combinedMultiplierBps(campaignMultiplierBps: number, levelMultiplierBps: number): number {
  return Math.min(MAX_MULTIPLIER_BPS, campaignMultiplierBps + levelMultiplierBps - BASE_MULTIPLIER_BPS);
}

export interface CampaignBoost {
  campaignId: string | null;
  multiplierBps: number;
  /** The campaign applied on its own (`autoApply`), because the earn asked for it (`preferAutoApply`). */
  autoApplied: boolean;
}

/** What an earn says about campaigns: the one it names, and whether one applied on its own comes first. */
export interface CampaignChoice {
  campaignId?: unknown;
  preferAutoApply?: unknown;
}

/**
 * The boost an earn gets (OCT-340). With `preferAutoApply: true` it gets the campaign live now that
 * the business set to apply on its own (`CampaignsRepository.findAutoApplied`), whatever it names;
 * when none is live, it goes on as if it had not asked. Otherwise it gets the campaign it names in
 * `campaignId`, and naming none (omitted or null) gets no campaign boost (1x): a campaign never applies
 * to an earn that did not ask for it. A named campaign that is not this organization's, not ACTIVE,
 * outside its `[startsAt, endsAt]` window, or without a multiplier is a 422: the earn is refused, never
 * earned at the base rate instead, which would hide a broken POS integration. Shared with the
 * sandbox, so both boost the same way.
 */
export async function campaignBoost(
  repo: Pick<CampaignsRepository, 'find' | 'findAutoApplied'>,
  organizationId: string,
  choice: CampaignChoice,
  now: Date = new Date(),
): Promise<CampaignBoost> {
  const { campaignId, preferAutoApply } = choice;
  if (preferAutoApply !== undefined && typeof preferAutoApply !== 'boolean') {
    throw new BadRequestException('preferAutoApply must be true or false');
  }
  if (
    campaignId !== undefined &&
    campaignId !== null &&
    (typeof campaignId !== 'string' || !UUID_PATTERN.test(campaignId))
  ) {
    throw new BadRequestException('campaignId must be a campaign id or null');
  }
  if (preferAutoApply) {
    const auto = await repo.findAutoApplied(organizationId, now);
    if (auto) return { campaignId: auto.id, multiplierBps: auto.multiplierBps!, autoApplied: true };
  }
  if (campaignId === undefined || campaignId === null) {
    return { campaignId: null, multiplierBps: BASE_MULTIPLIER_BPS, autoApplied: false };
  }
  const campaign = await repo.find(organizationId, campaignId as string);
  if (!campaign) throw new UnprocessableEntityException(`Campaign ${campaignId} was not found for this organization`);
  if (campaign.status !== 'ACTIVE') {
    throw new UnprocessableEntityException(`Campaign ${campaignId} is ${campaign.status}, not ACTIVE`);
  }
  if (now < campaign.startsAt) {
    throw new UnprocessableEntityException(`Campaign ${campaignId} starts at ${campaign.startsAt.toISOString()}`);
  }
  if (now > campaign.endsAt) {
    throw new UnprocessableEntityException(`Campaign ${campaignId} ended at ${campaign.endsAt.toISOString()}`);
  }
  if (campaign.multiplierBps === null) {
    throw new UnprocessableEntityException(`Campaign ${campaignId} boosts no earn; it only groups vouchers`);
  }
  return { campaignId: campaignId as string, multiplierBps: campaign.multiplierBps, autoApplied: false };
}
