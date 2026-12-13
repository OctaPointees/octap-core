import { BadRequestException, Injectable } from '@nestjs/common';
import {
  VOUCHER_MIN_USE_WINDOW_MS,
  type CreateVoucherRequest,
  type VoucherPlanAudience,
  type VoucherPlanIssue,
  type VoucherPlanPreview,
  type VoucherPlanVoucher,
} from '@octap/contracts';
import { ProgramNotProvisionedError, resolveProgramConfig } from '#domain/programs/program-config.js';
import { errorField } from '#domain/rewards/voucher-batch.js';
import { assertVoucherDatesAhead, validateVoucher } from '#domain/rewards/voucher-validation.js';
import { CampaignsRepository } from '#infra/db/repositories/campaigns.repository.js';
import {
  ProgramAnalyticsRepository,
  type AudienceCounts,
} from '#infra/db/repositories/program-analytics.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import { ACTIVE_DAYS, DORMANT_DAYS, ProgramAnalyticsService } from './program-analytics.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far back the redemption rate looks. */
export const PLAN_HISTORY_DAYS = 90;
/** What `history` counts, said with every preview. */
export const HISTORY_NOTE =
  'Vouchers claimed in the window and how many of those were used. Recent claims may not be used yet, so the rate reads a little low.';
/** Fewer claims than this in the window give no rate: too little to estimate from. */
export const PLAN_MIN_CLAIMS = 10;
const AUDIENCES: readonly VoucherPlanAudience[] = ['all', 'active', 'lapsing', 'dormant', 'never_transacted'];
const AUDIENCE_KEY: Record<VoucherPlanAudience, keyof AudienceCounts> = {
  all: 'all',
  active: 'active',
  lapsing: 'lapsing',
  dormant: 'dormant',
  never_transacted: 'neverTransacted',
};
/** A money amount: digits, at most two decimals, as `discountValue` takes it. */
const MONEY = /^\d{1,13}(\.\d{1,2})?$/;

/**
 * Checks a voucher plan without creating anything (`VoucherPlanPreview`): the same checks
 * `createVoucher` makes, the activation window, the campaign, the cost cap against a budget, and
 * estimates from the organization's own history. For the dashboard assistant and any MCP host, so a
 * plan is checked by Core rather than guessed by a model. Read-only: an Owner or Business Developer
 * may ask, as for every analytics read.
 */
@Injectable()
export class VoucherPlanService {
  constructor(
    private readonly analytics: ProgramAnalyticsService,
    private readonly repository: ProgramAnalyticsRepository,
    private readonly rewards: RewardsRepository,
    private readonly campaigns: CampaignsRepository,
    private readonly programs: ProgramsRepository,
  ) {}

  async preview(userId: string, organizationId: string, body: unknown, now = new Date()): Promise<VoucherPlanPreview> {
    // Access first, as on every console route: someone outside the organization learns nothing about the body.
    const settings = await this.analytics.withMemberAccess(userId, organizationId, (tx) =>
      this.repository.voucherPlanSettings(tx, organizationId),
    );
    const { voucher, audience, budget } = parseRequest(body);
    const errors: VoucherPlanIssue[] = [];
    const warnings: VoucherPlanIssue[] = [];

    const createBody: CreateVoucherRequest = { ...voucher, code: voucher.code ?? 'PLAN' };
    try {
      validateVoucher(createBody);
      // As creating it would: a start in the past is refused (an expiry in the past fails the 24 hours below).
      assertVoucherDatesAhead({ startsAt: createBody.startsAt }, undefined, now.getTime());
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      errors.push({ field: errorField(error.message), message: error.message });
    }
    if (voucher.code === undefined)
      warnings.push({ field: 'code', message: 'Creating the voucher needs a code, unique in the organization.' });

    const startsAt = voucher.startsAt ? new Date(voucher.startsAt) : now;
    if (
      voucher.expiresAt &&
      new Date(voucher.expiresAt).getTime() - Math.max(startsAt.getTime(), now.getTime()) < VOUCHER_MIN_USE_WINDOW_MS
    )
      errors.push({
        field: 'expiresAt',
        message: 'A voucher must stay valid for at least 24 hours to be activated: move expiresAt later.',
      });

    const activeSince = new Date(now.getTime() - ACTIVE_DAYS * DAY_MS);
    const dormantBefore = new Date(now.getTime() - DORMANT_DAYS * DAY_MS);
    const historyFrom = new Date(now.getTime() - PLAN_HISTORY_DAYS * DAY_MS);
    const { counts, totals, existing, campaign } = await this.analytics.withMemberAccess(
      userId,
      organizationId,
      async (tx) => ({
        counts: await this.repository.audienceCounts(
          tx,
          organizationId,
          activeSince,
          dormantBefore,
          voucher.pointsCost,
        ),
        totals: await this.repository.claimedCohort(tx, organizationId, { from: historyFrom, to: now }),
        existing: voucher.code ? await this.rewards.findVoucherByCode(organizationId, voucher.code, tx) : undefined,
        campaign: voucher.campaignId ? await this.campaigns.find(organizationId, voucher.campaignId, tx) : undefined,
      }),
    );

    if (existing)
      errors.push({ field: 'code', message: `Voucher code "${voucher.code}" already exists: choose another.` });
    if (voucher.campaignId) {
      if (!campaign) errors.push({ field: 'campaignId', message: 'No campaign with this id in the organization.' });
      else if (
        campaign.status === 'ENDED' ||
        campaign.status === 'ARCHIVED' ||
        campaign.endsAt.getTime() <= now.getTime()
      )
        errors.push({ field: 'campaignId', message: 'This campaign has ended and takes no new vouchers.' });
    }
    try {
      await resolveProgramConfig(this.programs, organizationId);
    } catch (error) {
      if (!(error instanceof ProgramNotProvisionedError)) throw error;
      warnings.push({
        field: null,
        message:
          "The organization's program is not set up on-chain yet, so the voucher can be created as a draft but not activated.",
      });
    }
    if (settings.approvalRequired)
      warnings.push({
        field: null,
        message:
          'This organization requires approval: a Business Developer submits the voucher and an Owner activates it.',
      });

    const cost = costOf(voucher, budget, settings.currency);
    if (cost.fitsBudget === false)
      errors.push({
        field: 'totalSupply',
        message: `It can cost up to ${cost.maxCost} ${settings.currency}, above the budget of ${budget} ${settings.currency}: lower totalSupply to at most ${cost.maxSupplyForBudget} or the discount.`,
      });
    if (cost.maxCost === null)
      warnings.push({
        field: voucher.totalSupply == null ? 'totalSupply' : 'discountType',
        message:
          voucher.totalSupply == null
            ? 'Unlimited supply: nothing caps what it can cost. Set totalSupply for a cap.'
            : 'A percentage or free-item voucher has no cost cap in OctaP: what it costs depends on the orders. Use FIXED_AMOUNT for a hard cap.',
      });

    const segment = counts[AUDIENCE_KEY[audience]];
    if (segment.members === 0)
      warnings.push({ field: null, message: `No active member is in the ${audience} group today.` });
    else if (segment.canAfford === 0 && voucher.pointsCost > 0)
      warnings.push({
        field: 'pointsCost',
        message: `No member of the ${audience} group holds ${voucher.pointsCost} points yet: lower pointsCost or give them time to earn.`,
      });

    const redeemRate = totals.claimed >= PLAN_MIN_CLAIMS ? round(totals.redeemed / totals.claimed, 4) : null;
    if (redeemRate === null)
      warnings.push({
        field: null,
        message: `Fewer than ${PLAN_MIN_CLAIMS} vouchers were claimed in the last ${PLAN_HISTORY_DAYS} days, too few to estimate how many get used.`,
      });
    const usesIfAllClaimed =
      redeemRate !== null && voucher.totalSupply ? Math.round(voucher.totalSupply * redeemRate) : null;
    const costIfAllClaimed =
      usesIfAllClaimed !== null && voucher.discountType === 'FIXED_AMOUNT' && voucher.discountValue
        ? fromCents(toCents(voucher.discountValue) * BigInt(usesIfAllClaimed))
        : null;

    return {
      valid: errors.length === 0,
      errors,
      warnings,
      cost,
      audience: {
        segment: audience,
        members: segment.members,
        canAffordPointsCost: segment.canAfford,
        activeDays: ACTIVE_DAYS,
        dormantDays: DORMANT_DAYS,
      },
      history: {
        days: PLAN_HISTORY_DAYS,
        claimed: totals.claimed,
        redeemed: totals.redeemed,
        redeemRate,
        minClaims: PLAN_MIN_CLAIMS,
        note: HISTORY_NOTE,
      },
      estimate: { usesIfAllClaimed, costIfAllClaimed },
    };
  }
}

/** The body's shape, before `validateVoucher` checks the voucher's fields themselves. */
function parseRequest(body: unknown): { voucher: VoucherPlanVoucher; audience: VoucherPlanAudience; budget?: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestException('Voucher plan body must be an object');
  const { voucher, audience = 'all', budget, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length) throw new BadRequestException('Voucher plan body contains unsupported fields');
  if (!voucher || typeof voucher !== 'object' || Array.isArray(voucher))
    throw new BadRequestException('voucher must be an object with the fields of a new voucher');
  const plan = voucher as VoucherPlanVoucher;
  if (typeof plan.pointsCost !== 'number' || !Number.isSafeInteger(plan.pointsCost) || plan.pointsCost < 0)
    throw new BadRequestException('voucher.pointsCost must be a nonnegative safe integer');
  if ('status' in plan || 'terms' in plan || 'metadata' in plan)
    throw new BadRequestException('voucher takes the fields of a new draft voucher: no status, terms or metadata');
  if (typeof audience !== 'string' || !AUDIENCES.includes(audience as VoucherPlanAudience))
    throw new BadRequestException(`audience must be one of ${AUDIENCES.join(', ')}`);
  if (budget !== undefined && (typeof budget !== 'string' || !MONEY.test(budget) || toCents(budget) === 0n))
    throw new BadRequestException('budget must be a positive decimal string with at most two decimal places');
  return { voucher: plan, audience: audience as VoucherPlanAudience, ...(budget === undefined ? {} : { budget }) };
}

/** The cost cap, which only a FIXED_AMOUNT voucher with a supply has, and how it sits against a budget. */
function costOf(voucher: VoucherPlanVoucher, budget: string | undefined, currency: string): VoucherPlanPreview['cost'] {
  const fixed =
    voucher.discountType === 'FIXED_AMOUNT' &&
    typeof voucher.discountValue === 'string' &&
    MONEY.test(voucher.discountValue)
      ? toCents(voucher.discountValue)
      : null;
  const supply = typeof voucher.totalSupply === 'number' && voucher.totalSupply > 0 ? voucher.totalSupply : null;
  const maxCost = fixed !== null && fixed > 0n && supply !== null ? fixed * BigInt(supply) : null;
  const budgetCents = budget === undefined ? null : toCents(budget);
  return {
    currency,
    maxCost: maxCost === null ? null : fromCents(maxCost),
    budget: budget ?? null,
    fitsBudget: maxCost === null || budgetCents === null ? null : maxCost <= budgetCents,
    maxSupplyForBudget: fixed !== null && fixed > 0n && budgetCents !== null ? Number(budgetCents / fixed) : null,
  };
}

/** A decimal string with at most two decimals, in hundredths, exactly. */
function toCents(value: string): bigint {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}

function fromCents(cents: bigint): string {
  const whole = cents / 100n;
  const fraction = cents % 100n;
  return fraction === 0n ? whole.toString() : `${whole}.${fraction.toString().padStart(2, '0').replace(/0$/, '')}`;
}

const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;
