import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  CAMPAIGN_MAX_DESCRIPTION_LENGTH,
  CAMPAIGN_MAX_MULTIPLIER_BPS,
  CAMPAIGN_MAX_NAME_LENGTH,
  CAMPAIGN_METADATA_KEY_PATTERN,
  CAMPAIGN_METADATA_MAX_KEY_LENGTH,
  CAMPAIGN_METADATA_MAX_KEYS,
  CAMPAIGN_METADATA_MAX_VALUE_LENGTH,
  CAMPAIGN_VOUCHERS_MAX,
  type CampaignDetailDto,
  type CampaignDto,
  type CampaignVoucherActionResponse,
  type CreateCampaignRequest,
  type UpdateCampaignRequest,
} from '@octap/contracts';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { EDITING_AN_APPROVED_CAMPAIGN, onlyInConsole } from '#domain/identity/email-code-changes.js';
import {
  CampaignsRepository,
  type Campaign,
  type CampaignEdit,
  type CampaignTransition,
} from '#infra/db/repositories/campaigns.repository.js';
import { UUID_PATTERN } from '#infra/db/repositories/console-access.js';
import {
  ConsoleAccessError,
  ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import {
  RewardsRepository,
  type VoucherActor,
  type VoucherBatchActionRow,
} from '#infra/db/repositories/rewards.repository.js';
import { requireProgramConfig } from '../programs/program-config.js';
import { actorOf, bodyOf, seenOf } from './console-rewards.service.js';
import { PAST_DATE_GRACE_MS } from './voucher-validation.js';
import { toHttpError, toVoucherDto } from './rewards.service.js';

const READ_DENIED = 'Only an active Owner or Business Developer of an active organization can view its campaigns';
const WRITE_DENIED =
  'Only an active Owner or Business Developer of an active organization can create or change campaigns or change their vouchers';
const OWNER_DENIED =
  'Only an active Owner of an active organization can activate, pause, resume, end or archive a campaign';
const PAUSE_DENIED = 'Only an active Owner of an active organization can pause or resume its rewards';

/** Who sends an edit: an approved campaign's edit is made in the console only. */
export interface CampaignEditAccess {
  /** An MCP host's write, or one confirmed from the dashboard assistant. */
  throughAi: boolean;
}

/**
 * Campaigns for a merchant API key (OCT-340): read only, so a POS can list the campaigns that boost
 * an earn right now and let the cashier pick one for `earnPoints({ campaignId })`. Creating and
 * approving campaigns stays in the console.
 */
@Injectable()
export class CampaignsService {
  constructor(private readonly campaigns: CampaignsRepository) {}

  /** Every campaign but archived ones, newest first; with `live`, only those that boost an earn now. */
  async list(orgId: string, live?: unknown): Promise<CampaignDto[]> {
    const onlyLive = parseFlag(live, 'live');
    await this.campaigns.closeDueFor(orgId);
    const now = new Date();
    const rows = (await this.campaigns.list(orgId, false)).map((c) => toCampaignDto(c, now));
    return onlyLive ? rows.filter((c) => c.earnBoostLive) : rows;
  }

  /** Another organization's campaign is a 404. */
  async get(orgId: string, campaignId: string): Promise<CampaignDto> {
    await this.campaigns.closeDueFor(orgId);
    const campaign = await this.campaigns.find(orgId, campaignId);
    if (!campaign) throw new NotFoundException('Campaign not found');
    return toCampaignDto(campaign);
  }
}

/**
 * Campaigns from the console (OCT-340). The Owner and a Business Developer read them and create them
 * as DRAFTs. Only the Owner moves a campaign's own status: activating a DRAFT is its approval, and
 * nothing is boosted before it. An earn opts into a campaign with `campaignId`, or gets an
 * auto-applied one (`campaign-boost.ts`). A DRAFT can be edited by either; an approved one only by the
 * Owner, and only its name, description, end and auto-apply (`CampaignsRepository.update`). Vouchers
 * join one when they are created, alone or in a batch, or later (`addVouchers`, `removeVouchers`).
 *
 * The bulk voucher actions (`…/vouchers/activate|pause|resume|archive`) are the batch ones
 * (`RewardsRepository`'s shared loop) over the campaign's vouchers, with the same rules for who may
 * do what: a Business Developer's activation is a submission while approval is required, and only
 * the Owner pauses or resumes.
 */
@Injectable()
export class ConsoleCampaignsService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly campaigns: CampaignsRepository,
    private readonly rewardsRepo: RewardsRepository,
    private readonly programsRepo: ProgramsRepository,
  ) {}

  private async run<T>(message: string, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException(message);
      throw toHttpError(error);
    }
  }

  list(userId: string, orgId: string, includeArchived?: unknown): Promise<CampaignDto[]> {
    const archived = parseFlag(includeArchived);
    return this.run(READ_DENIED, async () => {
      await this.organizations.withAccess(userId, orgId, false, async () => undefined);
      await this.campaigns.closeDueFor(orgId);
      return (await this.campaigns.list(orgId, archived)).map((c) => toCampaignDto(c));
    });
  }

  /** The campaign's earn rule and its vouchers, on one screen. Another organization's is a 404. */
  detail(userId: string, orgId: string, campaignId: string): Promise<CampaignDetailDto> {
    return this.run(READ_DENIED, async () => {
      await this.organizations.withAccess(userId, orgId, false, async () => undefined);
      await this.campaigns.closeDueFor(orgId);
      const campaign = await this.campaigns.find(orgId, campaignId);
      if (!campaign) throw new NotFoundException('Campaign not found');
      await this.rewardsRepo.expireDueFor(orgId, { memberVouchers: 'none' });
      const vouchers = await this.rewardsRepo.listCampaignVouchers(orgId, campaignId);
      const approvals = await this.rewardsRepo.latestApprovals(
        orgId,
        vouchers.map((v) => v.id),
      );
      return {
        ...toCampaignDto(campaign),
        vouchers: vouchers.map((v) => toVoucherDto(v, approvals.get(v.id) ?? null)),
      };
    });
  }

  create(userId: string, orgId: string, body: unknown): Promise<CampaignDto> {
    const values = parseCreate(body);
    return this.run(WRITE_DENIED, () =>
      this.organizations.withEditorAccess(userId, orgId, async (tx) =>
        toCampaignDto(await this.campaigns.create(orgId, values, userId, tx)),
      ),
    );
  }

  /**
   * An edit; the repository decides what the campaign's status allows, and for whom. An approved
   * campaign's edit is made in the console only, as ending it is (`EDITING_AN_APPROVED_CAMPAIGN`): an
   * AI app can't make it. The repository asks under the campaign's lock, so a DRAFT approved while the
   * edit waits is checked as approved.
   */
  update(
    userId: string,
    orgId: string,
    campaignId: string,
    body: unknown,
    access: CampaignEditAccess,
  ): Promise<CampaignDto> {
    const edit = parseUpdate(body);
    const approvedEdit = async () => {
      if (access.throughAi) throw new ForbiddenException(onlyInConsole(EDITING_AN_APPROVED_CAMPAIGN));
    };
    return this.run(WRITE_DENIED, () =>
      this.organizations.withEditorAccess(userId, orgId, async (tx, role) =>
        toCampaignDto(
          await this.campaigns.update(orgId, campaignId, edit, { isOwner: role === 'OWNER', approvedEdit }, tx),
        ),
      ),
    );
  }

  /** Adds existing vouchers, moving any from another campaign; returns the campaign with its vouchers. */
  addVouchers(userId: string, orgId: string, campaignId: string, body: unknown): Promise<CampaignDetailDto> {
    return this.linkVouchers(userId, orgId, campaignId, body, 'add');
  }

  /** Takes vouchers out of the campaign; they stay as they are, in no campaign. */
  removeVouchers(userId: string, orgId: string, campaignId: string, body: unknown): Promise<CampaignDetailDto> {
    return this.linkVouchers(userId, orgId, campaignId, body, 'remove');
  }

  private async linkVouchers(
    userId: string,
    orgId: string,
    campaignId: string,
    body: unknown,
    mode: 'add' | 'remove',
  ): Promise<CampaignDetailDto> {
    const voucherIds = parseVoucherIds(body);
    await this.run(WRITE_DENIED, () =>
      this.organizations.withEditorAccess(userId, orgId, (tx) =>
        this.rewardsRepo.setCampaignVouchers(orgId, campaignId, voucherIds, mode, tx),
      ),
    );
    return this.detail(userId, orgId, campaignId);
  }

  transition(userId: string, orgId: string, campaignId: string, transition: CampaignTransition): Promise<CampaignDto> {
    return this.run(OWNER_DENIED, () =>
      this.organizations.withOwnerAccess(userId, orgId, async (tx) =>
        toCampaignDto(await this.campaigns.transition(orgId, campaignId, transition, userId, tx)),
      ),
    );
  }

  /** `seen`, as for a batch (OCT-324): the vouchers as the Owner reviewed them. */
  activateVouchers(
    userId: string,
    orgId: string,
    campaignId: string,
    input?: { seen?: unknown } | null,
  ): Promise<CampaignVoucherActionResponse> {
    const body = bodyOf(input);
    if (Object.keys(body).some((key) => key !== 'seen')) throw new BadRequestException('Only seen may be sent');
    const seen = body.seen === undefined ? null : seenOf(body.seen);
    return this.run(WRITE_DENIED, () =>
      this.organizations.withEditorAccess(userId, orgId, async (tx, role) => {
        await requireProgramConfig(
          { findByOrganization: (id: string) => this.programsRepo.findByOrganization(id, tx) },
          orgId,
        );
        const results = await this.rewardsRepo.activateCampaignVouchers(
          orgId,
          campaignId,
          actorOf(userId, role),
          tx,
          seen,
        );
        return this.actionResponse(orgId, campaignId, results, tx);
      }),
    );
  }

  /** Only the Owner pauses or resumes, as for a single voucher or a batch. */
  setVouchersPaused(
    userId: string,
    orgId: string,
    campaignId: string,
    paused: boolean,
  ): Promise<CampaignVoucherActionResponse> {
    return this.run(PAUSE_DENIED, () =>
      this.organizations.withOwnerAccess(userId, orgId, async (tx) => {
        const actor: VoucherActor = actorOf(userId, 'OWNER');
        const results = await this.rewardsRepo.setCampaignVouchersPaused(orgId, campaignId, paused, actor, tx);
        return this.actionResponse(orgId, campaignId, results, tx);
      }),
    );
  }

  archiveVouchers(userId: string, orgId: string, campaignId: string): Promise<CampaignVoucherActionResponse> {
    return this.run(WRITE_DENIED, () =>
      this.organizations.withEditorAccess(userId, orgId, async (tx, role) => {
        const results = await this.rewardsRepo.archiveCampaignVouchers(orgId, campaignId, actorOf(userId, role), tx);
        return this.actionResponse(orgId, campaignId, results, tx);
      }),
    );
  }

  private async actionResponse(
    orgId: string,
    campaignId: string,
    results: VoucherBatchActionRow[],
    tx: DrizzleDb,
  ): Promise<CampaignVoucherActionResponse> {
    // The response shows the campaign as it stands: ENDED once its window is over (OCT-343).
    await this.campaigns.closeDueFor(orgId, tx);
    const campaign = await this.campaigns.find(orgId, campaignId, tx);
    return {
      campaign: toCampaignDto(campaign!),
      vouchers: results.map(({ voucher, outcome, reason }) => ({
        voucherId: voucher.id,
        code: voucher.code,
        outcome,
        status: voucher.status,
        reason,
      })),
    };
  }
}

export function toCampaignDto(campaign: Campaign, now: Date = new Date()): CampaignDto {
  return {
    id: campaign.id,
    organizationId: campaign.organizationId,
    name: campaign.name,
    description: campaign.description,
    status: campaign.status,
    startsAt: campaign.startsAt.toISOString(),
    endsAt: campaign.endsAt.toISOString(),
    multiplierBps: campaign.multiplierBps,
    autoApply: campaign.autoApply,
    metadata: campaign.metadata ?? {},
    earnBoostLive:
      campaign.status === 'ACTIVE' &&
      campaign.multiplierBps !== null &&
      campaign.startsAt <= now &&
      now <= campaign.endsAt,
    createdByUserId: campaign.createdByUserId,
    approvedByUserId: campaign.approvedByUserId,
    approvedAt: campaign.approvedAt?.toISOString() ?? null,
    createdAt: campaign.createdAt.toISOString(),
    updatedAt: campaign.updatedAt.toISOString(),
  };
}

const CREATE_FIELDS = new Set(['name', 'description', 'startsAt', 'endsAt', 'multiplierBps', 'autoApply', 'metadata']);

/** A `CreateCampaignRequest`, checked field by field; any problem is a 400. */
export function parseCreate(
  body: unknown,
  now = Date.now(),
): Pick<Campaign, 'name' | 'description' | 'startsAt' | 'endsAt' | 'multiplierBps' | 'autoApply' | 'metadata'> {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestException('Campaign body must be an object');
  const input = body as Partial<Record<keyof CreateCampaignRequest, unknown>>;
  if (Object.keys(input).some((key) => !CREATE_FIELDS.has(key)))
    throw new BadRequestException('Campaign body contains unsupported fields');
  const name = nameOf(input.name);
  const description = descriptionOf(input.description ?? null);
  // Left out, it starts now: a caller's own "now" is already past when a user takes minutes to confirm it.
  const startsNow = input.startsAt === undefined;
  const startsAt = startsNow ? new Date(now) : isoDate(input.startsAt, 'startsAt');
  const endsAt = isoDate(input.endsAt, 'endsAt');
  if (!startsNow && endsAt <= startsAt) throw new BadRequestException('endsAt must be after startsAt');
  // A window can't be set in the past; "starts now" gets a few minutes for clock differences.
  if (endsAt.getTime() <= now) throw new BadRequestException('endsAt must be in the future');
  if (startsAt.getTime() < now - PAST_DATE_GRACE_MS) throw new BadRequestException('startsAt cannot be in the past');
  const multiplierBps = multiplierOf(input.multiplierBps ?? null);
  const autoApply = flagOf(input.autoApply ?? false, 'autoApply');
  if (autoApply && multiplierBps === null)
    throw new BadRequestException('Only a campaign with a multiplier can apply on its own');
  const metadata = metadataOf(input.metadata ?? {});
  return { name, description, startsAt, endsAt, multiplierBps, autoApply, metadata };
}

/**
 * An `UpdateCampaignRequest`: only the fields sent, each checked alone; a change that leaves nothing is
 * a 400. How they fit together and with the campaign's status is the repository's check.
 */
export function parseUpdate(body: unknown, now = Date.now()): CampaignEdit {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestException('Campaign body must be an object');
  const input = body as Partial<Record<keyof UpdateCampaignRequest, unknown>>;
  if (Object.keys(input).some((key) => !CREATE_FIELDS.has(key)))
    throw new BadRequestException('Campaign body contains unsupported fields');
  const edit: CampaignEdit = {};
  if (input.name !== undefined) edit.name = nameOf(input.name);
  if (input.description !== undefined) edit.description = descriptionOf(input.description);
  if (input.startsAt !== undefined) {
    edit.startsAt = isoDate(input.startsAt, 'startsAt');
    if (edit.startsAt.getTime() < now - PAST_DATE_GRACE_MS)
      throw new BadRequestException('startsAt cannot be in the past');
  }
  if (input.endsAt !== undefined) edit.endsAt = isoDate(input.endsAt, 'endsAt');
  if (input.multiplierBps !== undefined) edit.multiplierBps = multiplierOf(input.multiplierBps);
  if (input.autoApply !== undefined) edit.autoApply = flagOf(input.autoApply, 'autoApply');
  if (input.metadata !== undefined) edit.metadata = metadataOf(input.metadata);
  if (Object.keys(edit).length === 0) throw new BadRequestException('Send at least one field to change');
  return edit;
}

/** A `CampaignVouchersRequest`'s ids: 1 to `CAMPAIGN_VOUCHERS_MAX` voucher UUIDs, no repeats. */
export function parseVoucherIds(body: unknown): string[] {
  const input = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== 'voucherIds'))
    throw new BadRequestException('Only voucherIds may be sent');
  const ids = input.voucherIds;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > CAMPAIGN_VOUCHERS_MAX ||
    ids.some((id) => typeof id !== 'string' || !UUID_PATTERN.test(id))
  )
    throw new BadRequestException(`voucherIds must be 1 to ${CAMPAIGN_VOUCHERS_MAX} voucher ids`);
  if (new Set(ids).size !== ids.length) throw new BadRequestException('voucherIds has the same voucher twice');
  return ids as string[];
}

function nameOf(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > CAMPAIGN_MAX_NAME_LENGTH)
    throw new BadRequestException(`name must be a nonempty string of at most ${CAMPAIGN_MAX_NAME_LENGTH} characters`);
  return name;
}

function descriptionOf(value: unknown): string | null {
  if (value !== null && (typeof value !== 'string' || value.length > CAMPAIGN_MAX_DESCRIPTION_LENGTH))
    throw new BadRequestException(
      `description must be a string of at most ${CAMPAIGN_MAX_DESCRIPTION_LENGTH} characters`,
    );
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The store's own labels: an object of up to `CAMPAIGN_METADATA_MAX_KEYS` string values, keys matching
 * `CAMPAIGN_METADATA_KEY_PATTERN`. OctaP keeps them as sent and never reads them.
 */
export function metadataOf(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new BadRequestException('metadata must be an object of string values');
  const entries = Object.entries(value);
  if (entries.length > CAMPAIGN_METADATA_MAX_KEYS)
    throw new BadRequestException(`metadata can have at most ${CAMPAIGN_METADATA_MAX_KEYS} keys`);
  for (const [key, item] of entries) {
    // A client that spreads the labels into an object of its own would set its prototype with these.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      throw new BadRequestException(`metadata key "${key}" is reserved`);
    if (!CAMPAIGN_METADATA_KEY_PATTERN.test(key))
      throw new BadRequestException(
        `metadata key "${key.slice(0, 60)}" must be 1 to ${CAMPAIGN_METADATA_MAX_KEY_LENGTH} letters, digits, _, - or .`,
      );
    if (typeof item !== 'string' || item.length > CAMPAIGN_METADATA_MAX_VALUE_LENGTH)
      throw new BadRequestException(
        `metadata "${key}" must be a string of at most ${CAMPAIGN_METADATA_MAX_VALUE_LENGTH} characters`,
      );
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function multiplierOf(value: unknown): number | null {
  if (
    value !== null &&
    (typeof value !== 'number' || !Number.isInteger(value) || value <= 10_000 || value > CAMPAIGN_MAX_MULTIPLIER_BPS)
  )
    throw new BadRequestException(
      `multiplierBps must be a whole number above 10000 (1x) and at most ${CAMPAIGN_MAX_MULTIPLIER_BPS} (10x), or null`,
    );
  return value as number | null;
}

function flagOf(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new BadRequestException(`${name} must be true or false`);
  return value;
}

function isoDate(value: unknown, field: string): Date {
  const at = typeof value === 'string' ? new Date(value) : null;
  if (!at || Number.isNaN(at.getTime())) throw new BadRequestException(`${field} must be an ISO 8601 timestamp`);
  return at;
}

/** `?includeArchived=true` arrives as a string; a boolean is fine too. */
function parseFlag(value: unknown, name = 'includeArchived'): boolean {
  if (value === undefined || value === false || value === 'false') return false;
  if (value === true || value === 'true') return true;
  throw new BadRequestException(`${name} must be true or false`);
}
