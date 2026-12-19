import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  LICENSE_FEATURES,
  LICENSE_LIMIT_KEYS,
  LICENSE_TIERS,
  type CreateLicensePlanRequest,
  type PublicLicensePlanDto,
  type LicenseEntitlements,
  type LicenseErrorBody,
  type LicenseRefusalCounts,
  type LicenseFeature,
  type LicenseLimits,
  type LicensePlanDto,
  type LicenseTier,
  type OrganizationLicenseDto,
  type OrganizationLicenseHistoryDto,
  type PlatformLicenseListItem,
  type PlatformLicensePage,
  type RenewLicenseRequest,
  type UpdateLicensePlanRequest,
} from '@octap/contracts';
import {
  ConsoleAccessError,
  ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';
import { ConsoleNotFoundError } from '#infra/db/repositories/console-access.js';
import { recordPlatformRead } from '#infra/db/repositories/audit.repository.js';
import {
  LastTrialPlanError,
  LicensesRepository,
  type License,
  type LicensePlan,
  type LicensePlanPatch,
  type PlatformLicenseFilter,
  type PlatformLicenseRow,
} from '#infra/db/repositories/licenses.repository.js';
import { daysLeft, graceEndsAt, licensePeriod, licenseState } from '#infra/db/repositories/license-period.js';

const MAX_NAME_LENGTH = 80;
const MAX_PRICE_VND = 2_000_000_000;
const MAX_TERM_MONTHS = 36;
const MAX_DURATION_DAYS = 3650;
const MAX_LIMIT = 2_000_000_000;

const isWhole = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/**
 * The organization's license and what it uses (OCT-329), the plan catalogue the System Admin
 * manages, and the System Admin's renewal. Limits and expiry are enforced in the repositories
 * (`license-enforcement.ts`), and reminders are sent by `LicenseExpiryWorker`.
 */
@Injectable()
export class LicenseService {
  constructor(
    private readonly licenses: LicensesRepository,
    private readonly access: ConsoleOrganizationsRepository,
  ) {}

  /** The current license and its usage; `license: null` for an organization that never had one. */
  async read(organizationId: string, now = new Date()): Promise<OrganizationLicenseDto> {
    const license = await this.licenses.current(organizationId, now);
    if (!license) return { organizationId, license: null, usage: null };
    const period = licensePeriod(license.startsAt, license.endsAt, now);
    const counts = await this.licenses.usage(organizationId, license, period.start);
    return {
      organizationId,
      license: toLicenseDto(license, now),
      usage: {
        periodStart: period.start.toISOString(),
        periodEnd: period.end.toISOString(),
        transactionsMonthly: counts.transactions,
        members: counts.members,
        apiKeys: counts.apiKeys,
        teamMembers: counts.teamMembers,
        assistantTokensMonthly: counts.assistantTokens,
      },
    };
  }

  /** For an active Owner or Business Developer of an active organization; anyone else gets 403. */
  /** For the System Admin: an organization that doesn't exist is a 404, not "no license". */
  async readForPlatform(organizationId: string): Promise<OrganizationLicenseDto> {
    if (!(await this.licenses.organizationExists(organizationId)))
      throw new NotFoundException('Organization not found');
    return this.read(organizationId);
  }

  /**
   * Every organization's license and usage, for the System Admin (OCT-346). Not audited: it is a
   * list across organizations, which OCT-352 leaves unrecorded, like the platform notification feed.
   */
  async listForPlatform(filter: PlatformLicenseFilter, now = new Date()): Promise<PlatformLicensePage> {
    const { rows, total } = await this.licenses.listForPlatform(filter, now);
    return {
      items: rows.map((row) => toPlatformListItem(row, now)),
      total,
      limit: filter.limit,
      offset: filter.offset,
    };
  }

  /**
   * Every license the organization had and the transactions each license month counted, for the
   * System Admin (OCT-346). It reads one organization's own records, so it is recorded in that
   * organization's audit log as `platform.license_history.read` (OCT-352). 404 for an organization
   * that doesn't exist.
   */
  async historyForPlatform(
    userId: string,
    organizationId: string,
    now = new Date(),
  ): Promise<OrganizationLicenseHistoryDto> {
    try {
      return await this.access.withPlatformAdmin(userId, organizationId, async (tx) => {
        const history = await this.licenses.history(organizationId, tx);
        await recordPlatformRead(tx, organizationId, 'platform.license_history.read', { view: 'history' });
        return {
          organizationId,
          licenses: history.map(({ license, months }) => ({
            id: license.id,
            planId: license.planId,
            tier: license.tier,
            planName: license.planName,
            source: license.source,
            entitlements: license.entitlements,
            startsAt: license.startsAt.toISOString(),
            endsAt: license.endsAt.toISOString(),
            state: licenseState(license.endsAt, now),
            replacedByLicenseId: license.replacedByLicenseId,
            months: months.map((month) => ({
              periodStart: month.periodStart.toISOString(),
              periodEnd: month.periodEnd.toISOString(),
              transactions: month.transactions,
              warned80At: month.warned80At?.toISOString() ?? null,
              warned100At: month.warned100At?.toISOString() ?? null,
              refused: { transactions: month.refusedTransactions, resources: month.refusedResources },
              lastRefusedAt: month.lastRefusedAt?.toISOString() ?? null,
            })),
          })),
        };
      });
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin access is required');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Organization not found');
      throw error;
    }
  }

  /** See `LicensesRepository.recordRefusal`. */
  recordRefusal(organizationId: string, refusal: LicenseErrorBody): Promise<LicenseRefusalCounts | null> {
    return this.licenses.recordRefusal(organizationId, refusal);
  }

  async readAsMember(userId: string, organizationId: string): Promise<OrganizationLicenseDto> {
    try {
      await this.access.withAccess(userId, organizationId, false, async () => undefined);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      throw error;
    }
    return this.read(organizationId);
  }

  /** What an Owner can buy, cheapest first. */
  async listOffered(): Promise<LicensePlanDto[]> {
    return (await this.licenses.listPlans(true)).map(toPlanDto);
  }

  /** The active catalogue for anyone, signed in or not (octap.biz/plans): the shown price only. */
  async listPublic(): Promise<PublicLicensePlanDto[]> {
    return (await this.licenses.listActivePlans()).map(toPublicPlanDto);
  }

  /** The whole catalogue, inactive and granted-only plans included. */
  async listAll(): Promise<LicensePlanDto[]> {
    return (await this.licenses.listPlans(false)).map(toPlanDto);
  }

  async createPlan(input: CreateLicensePlanRequest): Promise<LicensePlanDto> {
    const body = objectOf(input);
    if (!LICENSE_TIERS.includes(body.tier as LicenseTier))
      throw new BadRequestException(`tier must be one of ${LICENSE_TIERS.join(', ')}`);
    const values = checkPlanFields(body, ['tier']);
    const plan = {
      termMonthsAllowed: [],
      durationDays: null,
      purchasable: true,
      active: true,
      ...values,
    };
    checkSellable(plan);
    return toPlanDto(
      await this.licenses.createPlan({
        ...plan,
        tier: body.tier as LicenseTier,
        name: values.name!,
        monthlyPriceVnd: values.monthlyPriceVnd!,
        entitlements: values.entitlements!,
      }),
    );
  }

  /** Licenses already granted from this plan keep the entitlements they were given. */
  async updatePlan(id: string, input: UpdateLicensePlanRequest): Promise<LicensePlanDto> {
    const body = objectOf(input);
    if ('tier' in body) throw new BadRequestException("A plan's tier can't change; create another plan");
    const patch = checkPlanFields(body, []);
    if (!Object.keys(patch).length) throw new BadRequestException('Provide at least one field to change');
    const current = await this.licenses.findPlan(id);
    if (!current) throw new NotFoundException('License plan not found');
    checkSellable({ ...current, ...patch });
    try {
      return toPlanDto((await this.licenses.updatePlan(id, patch))!);
    } catch (error) {
      if (error instanceof LastTrialPlanError) throw new ConflictException(error.message);
      throw error;
    }
  }

  /**
   * System Admin: grants `months` of a plan to an organization (`source: ADMIN`), audited. A higher
   * tier than the license in force is an upgrade that starts now, with what is left of the old one
   * added as days; otherwise it follows the latest license (see `renewLicenseIn`). Owners buy the
   * same way through OCT-330's orders.
   */
  async renew(organizationId: string, input: RenewLicenseRequest): Promise<OrganizationLicenseDto> {
    const body = objectOf(input);
    const unknown = Object.keys(body).filter((key) => key !== 'planId' && key !== 'months');
    if (unknown.length) throw new BadRequestException(`Unknown field: ${unknown.join(', ')}`);
    if (typeof body.planId !== 'string' || !UUID.test(body.planId))
      throw new BadRequestException('planId must be a license plan id');
    if (!isWhole(body.months, 1, MAX_TERM_MONTHS))
      throw new BadRequestException(`months must be a whole number from 1 to ${MAX_TERM_MONTHS}`);
    const plan = await this.licenses.findPlan(body.planId);
    if (!plan) throw new NotFoundException('License plan not found');
    if (!plan.active) throw new BadRequestException('This plan is no longer offered');
    if (plan.tier === 'TRIAL') throw new BadRequestException('A trial is granted on approval, not renewed');
    const granted = await this.licenses.renew({ organizationId, plan, months: body.months, source: 'ADMIN' });
    if (!granted) throw new NotFoundException('Organization not found');
    return this.read(organizationId);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function objectOf(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new BadRequestException('Body must be an object');
  return input as Record<string, unknown>;
}

const PLAN_FIELDS = [
  'name',
  'monthlyPriceVnd',
  'listPriceVnd',
  'termMonthsAllowed',
  'durationDays',
  'entitlements',
  'purchasable',
  'active',
] as const;

/** Checks the plan fields present in `body`; anything else, apart from `allowed`, is refused. */
function checkPlanFields(body: Record<string, unknown>, allowed: string[]): LicensePlanPatch {
  const unknown = Object.keys(body).filter(
    (key) => !(PLAN_FIELDS as readonly string[]).includes(key) && !allowed.includes(key),
  );
  if (unknown.length) throw new BadRequestException(`Unknown field: ${unknown.join(', ')}`);
  const patch: LicensePlanPatch = {};
  if (body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > MAX_NAME_LENGTH)
      throw new BadRequestException(`name must be 1 to ${MAX_NAME_LENGTH} characters`);
    patch.name = name;
  }
  if (body.monthlyPriceVnd !== undefined) {
    if (!isWhole(body.monthlyPriceVnd, 0, MAX_PRICE_VND))
      throw new BadRequestException('monthlyPriceVnd must be a whole number of VND, 0 or more');
    patch.monthlyPriceVnd = body.monthlyPriceVnd;
  }
  if (body.listPriceVnd !== undefined) {
    if (body.listPriceVnd !== null && !isWhole(body.listPriceVnd, 0, MAX_PRICE_VND))
      throw new BadRequestException('listPriceVnd must be null or a whole number of VND, 0 or more');
    patch.listPriceVnd = body.listPriceVnd;
  }
  if (body.termMonthsAllowed !== undefined) {
    const terms = body.termMonthsAllowed;
    if (
      !Array.isArray(terms) ||
      !terms.every((term) => isWhole(term, 1, MAX_TERM_MONTHS)) ||
      new Set(terms).size !== terms.length
    )
      throw new BadRequestException(`termMonthsAllowed must be distinct whole months from 1 to ${MAX_TERM_MONTHS}`);
    patch.termMonthsAllowed = [...(terms as number[])].sort((a, b) => a - b);
  }
  if (body.durationDays !== undefined) {
    if (body.durationDays !== null && !isWhole(body.durationDays, 1, MAX_DURATION_DAYS))
      throw new BadRequestException(
        `durationDays must be null or a whole number of days from 1 to ${MAX_DURATION_DAYS}`,
      );
    patch.durationDays = body.durationDays as number | null;
  }
  if (body.entitlements !== undefined) patch.entitlements = checkEntitlements(body.entitlements);
  for (const flag of ['purchasable', 'active'] as const) {
    if (body[flag] === undefined) continue;
    if (typeof body[flag] !== 'boolean') throw new BadRequestException(`${flag} must be true or false`);
    patch[flag] = body[flag] as boolean;
  }
  return patch;
}

/** Exactly the known features (each once) and every limit, each a positive whole number or null. */
export function checkEntitlements(value: unknown): LicenseEntitlements {
  const body = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  const features = body?.features;
  const limits = body?.limits;
  if (
    !Array.isArray(features) ||
    !features.every((feature) => LICENSE_FEATURES.includes(feature as LicenseFeature)) ||
    new Set(features).size !== features.length
  )
    throw new BadRequestException(
      `entitlements.features must list distinct features from: ${LICENSE_FEATURES.join(', ')}`,
    );
  if (!limits || typeof limits !== 'object' || Array.isArray(limits))
    throw new BadRequestException('entitlements.limits must be an object');
  const given = limits as Record<string, unknown>;
  const extra = Object.keys(given).filter((key) => !(LICENSE_LIMIT_KEYS as readonly string[]).includes(key));
  if (extra.length) throw new BadRequestException(`Unknown limit: ${extra.join(', ')}`);
  const checked = {} as LicenseLimits;
  for (const key of LICENSE_LIMIT_KEYS) {
    // Added after the others (2026-12-20): a client that leaves it out means no limit.
    const limit = key === 'assistantTokensMonthly' && given[key] === undefined ? null : given[key];
    if (limit !== null && !isWhole(limit, 1, MAX_LIMIT))
      throw new BadRequestException(`entitlements.limits.${key} must be a positive whole number, or null for no limit`);
    checked[key] = limit as number | null;
  }
  return { features: features as LicenseFeature[], limits: checked };
}

/** An Owner can only buy a plan sold by the month. */
function checkSellable(plan: { purchasable?: boolean; termMonthsAllowed?: number[] }) {
  if (plan.purchasable && !plan.termMonthsAllowed?.length)
    throw new BadRequestException('A purchasable plan needs at least one term in termMonthsAllowed');
}

export function toPlanDto(plan: LicensePlan): LicensePlanDto {
  return {
    id: plan.id,
    tier: plan.tier,
    name: plan.name,
    monthlyPriceVnd: plan.monthlyPriceVnd,
    listPriceVnd: plan.listPriceVnd,
    termMonthsAllowed: plan.termMonthsAllowed,
    durationDays: plan.durationDays,
    entitlements: plan.entitlements,
    purchasable: plan.purchasable,
    active: plan.active,
    createdAt: plan.createdAt.toISOString(),
    updatedAt: plan.updatedAt.toISOString(),
  };
}

/** The price charged stays private: a visitor sees the price the console shows. */
export function toPublicPlanDto(plan: LicensePlan): PublicLicensePlanDto {
  return {
    tier: plan.tier,
    name: plan.name,
    monthlyPriceVnd: plan.listPriceVnd ?? plan.monthlyPriceVnd,
    termMonthsAllowed: plan.termMonthsAllowed,
    durationDays: plan.durationDays,
    entitlements: plan.entitlements,
    purchasable: plan.purchasable,
  };
}

function toLicenseDto(license: License, now: Date): NonNullable<OrganizationLicenseDto['license']> {
  return {
    id: license.id,
    organizationId: license.organizationId,
    planId: license.planId,
    tier: license.tier,
    planName: license.planName,
    entitlements: license.entitlements,
    source: license.source,
    startsAt: license.startsAt.toISOString(),
    endsAt: license.endsAt.toISOString(),
    graceEndsAt: graceEndsAt(license.endsAt).toISOString(),
    state: licenseState(license.endsAt, now),
    daysLeft: daysLeft(license.endsAt, now),
  };
}

function toPlatformListItem(row: PlatformLicenseRow, now: Date): PlatformLicenseListItem {
  const license = row.license;
  const period = license ? licensePeriod(license.startsAt, license.endsAt, now) : null;
  const used: Record<keyof LicenseLimits, number> = {
    transactionsMonthly: row.transactions,
    members: row.members,
    apiKeys: row.apiKeys,
    teamMembers: row.teamMembers,
    assistantTokensMonthly: row.assistantTokens,
  };
  const usage = {} as PlatformLicenseListItem['usage'];
  for (const key of LICENSE_LIMIT_KEYS)
    usage[key] = {
      used: used[key],
      allowed: license?.entitlements.limits[key] ?? null,
      percent: row.percents[key] ?? null,
    };
  return {
    organizationId: row.organizationId,
    organizationName: row.organizationName,
    license: license && {
      id: license.id,
      planId: license.planId,
      tier: license.tier,
      planName: license.planName,
      source: license.source,
      startsAt: license.startsAt.toISOString(),
      endsAt: license.endsAt.toISOString(),
      graceEndsAt: graceEndsAt(license.endsAt).toISOString(),
      daysLeft: daysLeft(license.endsAt, now),
    },
    state: row.state,
    periodStart: period?.start.toISOString() ?? null,
    periodEnd: period?.end.toISOString() ?? null,
    usage,
    usagePercent: row.usagePercent,
    refusedThisMonth: row.refusedThisMonth,
  };
}
