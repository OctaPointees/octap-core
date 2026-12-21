import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  CAMPAIGN_IMAGE_MAX_BYTES,
  CAMPAIGN_MAX_DESCRIPTION_LENGTH,
  CAMPAIGN_MAX_MULTIPLIER_BPS,
  CAMPAIGN_MAX_NAME_LENGTH,
  CAMPAIGN_VOUCHERS_MAX,
  type CampaignDetailDto,
  type CampaignDto,
  type CampaignImageDto,
  type CampaignImageKind,
  type CampaignImageType,
  type CampaignVoucherActionResponse,
  type CreateCampaignRequest,
  type UpdateCampaignRequest,
} from '@octap/contracts';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { ConsoleEmailCodeService, type EmailCodeHolder } from '#domain/identity/console-email-code.service.js';
import {
  EDITING_AN_APPROVED_CAMPAIGN,
  emailCodeOnlyInConsole,
  emailCodeRequiredBody,
} from '#domain/identity/email-code-changes.js';
import { CampaignImageStore, campaignImageKey } from '#infra/clients/campaign-images/campaign-image-store.js';
import {
  CampaignsRepository,
  type Campaign,
  type CampaignImage,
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

/** Who sends an edit, for the email code an approved campaign's edit needs. */
export interface CampaignEditAccess {
  holder: EmailCodeHolder;
  /** An MCP host's write, or one confirmed from the dashboard assistant: never with a code. */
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
    const rows = await campaignDtos(this.campaigns, orgId, await this.campaigns.list(orgId, false));
    return onlyLive ? rows.filter((c) => c.earnBoostLive) : rows;
  }

  /** Another organization's campaign is a 404. */
  async get(orgId: string, campaignId: string): Promise<CampaignDto> {
    await this.campaigns.closeDueFor(orgId);
    const campaign = await this.campaigns.find(orgId, campaignId);
    if (!campaign) throw new NotFoundException('Campaign not found');
    return (await campaignDtos(this.campaigns, orgId, [campaign]))[0];
  }
}

/**
 * Campaigns from the console (OCT-340). The Owner and a Business Developer read them and create them
 * as DRAFTs. Only the Owner moves a campaign's own status: activating a DRAFT is its approval, and
 * nothing is boosted before it. An earn opts into a campaign with `campaignId`, or asks for the one
 * applying on its own with `preferAutoApply` (`campaign-boost.ts`); only one applies on its own at a
 * time (`CampaignsRepository`). A DRAFT can be edited by either; an approved one only by the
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
    private readonly emailCodes: ConsoleEmailCodeService,
    private readonly images: CampaignImageStore,
  ) {}

  private readonly logger = new Logger(ConsoleCampaignsService.name);

  private async dto(orgId: string, campaign: Campaign): Promise<CampaignDto> {
    return (await campaignDtos(this.campaigns, orgId, [campaign]))[0];
  }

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
      return campaignDtos(this.campaigns, orgId, await this.campaigns.list(orgId, archived));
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
        ...(await this.dto(orgId, campaign)),
        vouchers: vouchers.map((v) => toVoucherDto(v, approvals.get(v.id) ?? null)),
      };
    });
  }

  create(userId: string, orgId: string, body: unknown): Promise<CampaignDto> {
    const values = parseCreate(body);
    return this.run(WRITE_DENIED, () =>
      this.organizations.withEditorAccess(userId, orgId, async (tx) =>
        // New: no pictures yet.
        toCampaignDto(await this.campaigns.create(orgId, values, userId, tx), new Date(), []),
      ),
    );
  }

  /**
   * An edit; the repository decides what the campaign's status allows, and for whom. An approved
   * campaign's edit needs the Owner's email code, as ending it does (`EDITING_AN_APPROVED_CAMPAIGN`),
   * and an AI app can't make it. The repository asks under the campaign's lock, so a DRAFT approved
   * while the edit waits is checked as approved.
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
      if (access.throughAi) throw new ForbiddenException(emailCodeOnlyInConsole(EDITING_AN_APPROVED_CAMPAIGN));
      if (!(await this.emailCodes.isOpen(access.holder, orgId)))
        throw new ForbiddenException(emailCodeRequiredBody(EDITING_AN_APPROVED_CAMPAIGN));
    };
    return this.run(WRITE_DENIED, () =>
      this.organizations.withEditorAccess(userId, orgId, async (tx, role) =>
        this.dto(
          orgId,
          await this.campaigns.update(orgId, campaignId, edit, { isOwner: role === 'OWNER', approvedEdit }, tx),
        ),
      ),
    );
  }

  /**
   * Adds a picture: the cover (`COVER`, replacing the one before) or a detail (`DETAIL`, up to
   * `CAMPAIGN_MAX_DETAIL_IMAGES`). A JPEG, PNG or WebP of up to 5 MB, told by its content, not its
   * name. Either may on a DRAFT, only the Owner once approved, nobody once ENDED or ARCHIVED. The
   * bytes go to the bucket first; if the campaign refuses them, they are deleted again.
   */
  async addImage(
    userId: string,
    orgId: string,
    campaignId: string,
    kind: unknown,
    files: unknown,
  ): Promise<CampaignDto> {
    const imageKind = parseImageKind(kind);
    const file = parseImageFile(files);
    if (!this.images.configured)
      throw new ServiceUnavailableException('Campaign pictures are not set up on this server (CAMPAIGN_IMAGES_BUCKET)');
    const id = randomUUID();
    const key = campaignImageKey(orgId, campaignId, id);
    // The campaign must exist and be this organization's before anything is stored.
    await this.run(READ_DENIED, async () => {
      await this.organizations.withAccess(userId, orgId, false, async () => undefined);
      if (!(await this.campaigns.find(orgId, campaignId))) throw new NotFoundException('Campaign not found');
    });
    await this.images.put(key, file.buffer, file.contentType);
    let replacedId: string | null;
    try {
      ({ replacedId } = await this.run(WRITE_DENIED, () =>
        this.organizations.withEditorAccess(userId, orgId, (tx, role) =>
          this.campaigns.addImage(
            orgId,
            campaignId,
            { id, kind: imageKind, contentType: file.contentType, byteSize: file.buffer.length },
            { userId, isOwner: role === 'OWNER' },
            tx,
          ),
        ),
      ));
    } catch (error) {
      await this.forget([key]);
      throw error;
    }
    if (replacedId) await this.forget([campaignImageKey(orgId, campaignId, replacedId)]);
    return this.get(userId, orgId, campaignId);
  }

  /** Takes a picture off the campaign and deletes its bytes; who may is as for adding one. */
  async removeImage(userId: string, orgId: string, campaignId: string, imageId: string): Promise<CampaignDto> {
    const removed = await this.run(WRITE_DENIED, () =>
      this.organizations.withEditorAccess(userId, orgId, (tx, role) =>
        this.campaigns.removeImage(orgId, campaignId, imageId, { isOwner: role === 'OWNER' }, tx),
      ),
    );
    await this.forget([campaignImageKey(orgId, campaignId, removed.id)]);
    return this.get(userId, orgId, campaignId);
  }

  /** The campaign as the console shows it, without its vouchers. */
  private get(userId: string, orgId: string, campaignId: string): Promise<CampaignDto> {
    return this.run(READ_DENIED, async () => {
      await this.organizations.withAccess(userId, orgId, false, async () => undefined);
      const campaign = await this.campaigns.find(orgId, campaignId);
      if (!campaign) throw new NotFoundException('Campaign not found');
      return this.dto(orgId, campaign);
    });
  }

  /** Deletes stored bytes no row points at any more; a failure leaves an object nobody can load. */
  private async forget(keys: string[]): Promise<void> {
    try {
      await this.images.delete(keys);
    } catch (error) {
      this.logger.warn(`Could not delete campaign pictures ${keys.join(', ')}: ${String(error)}`);
    }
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
        this.dto(orgId, await this.campaigns.transition(orgId, campaignId, transition, userId, tx)),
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
      campaign: await this.dto(orgId, campaign!),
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

/** The campaigns as DTOs, with their pictures (one query for all of them). */
export async function campaignDtos(
  repo: Pick<CampaignsRepository, 'listImages'>,
  orgId: string,
  campaigns: Campaign[],
  now: Date = new Date(),
): Promise<CampaignDto[]> {
  const images = await repo.listImages(
    orgId,
    campaigns.map((c) => c.id),
  );
  return campaigns.map((c) =>
    toCampaignDto(
      c,
      now,
      images.filter((image) => image.campaignId === c.id),
    ),
  );
}

/**
 * Where a picture loads from: `GET /v1/public/campaign-images/:organizationId/:campaignId/:imageId`,
 * absolute when `PUBLIC_API_URL` is set, so a store's website on another origin can show it.
 */
export function campaignImageUrl(image: Pick<CampaignImage, 'organizationId' | 'campaignId' | 'id'>): string {
  const base = (process.env.PUBLIC_API_URL ?? '').replace(/\/+$/, '');
  return `${base}/v1/public/campaign-images/${image.organizationId}/${image.campaignId}/${image.id}`;
}

export function toCampaignImageDto(image: CampaignImage): CampaignImageDto {
  return {
    id: image.id,
    kind: image.kind,
    url: campaignImageUrl(image),
    contentType: image.contentType as CampaignImageType,
    byteSize: image.byteSize,
    position: image.position,
    createdAt: image.createdAt.toISOString(),
  };
}

/** `images` are this campaign's pictures, from `CampaignsRepository.listImages`. */
export function toCampaignDto(campaign: Campaign, now: Date, images: CampaignImage[]): CampaignDto {
  const cover = images.find((image) => image.kind === 'COVER');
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
    earnBoostLive:
      campaign.status === 'ACTIVE' &&
      campaign.multiplierBps !== null &&
      campaign.startsAt <= now &&
      now <= campaign.endsAt,
    coverImage: cover ? toCampaignImageDto(cover) : null,
    images: images.filter((image) => image.kind === 'DETAIL').map(toCampaignImageDto),
    createdByUserId: campaign.createdByUserId,
    approvedByUserId: campaign.approvedByUserId,
    approvedAt: campaign.approvedAt?.toISOString() ?? null,
    createdAt: campaign.createdAt.toISOString(),
    updatedAt: campaign.updatedAt.toISOString(),
  };
}

const CREATE_FIELDS = new Set(['name', 'description', 'startsAt', 'endsAt', 'multiplierBps', 'autoApply']);

/** A `CreateCampaignRequest`, checked field by field; any problem is a 400. */
export function parseCreate(
  body: unknown,
  now = Date.now(),
): Pick<Campaign, 'name' | 'description' | 'startsAt' | 'endsAt' | 'multiplierBps' | 'autoApply'> {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestException('Campaign body must be an object');
  const input = body as Partial<Record<keyof CreateCampaignRequest, unknown>>;
  if (Object.keys(input).some((key) => !CREATE_FIELDS.has(key)))
    throw new BadRequestException('Campaign body contains unsupported fields');
  const name = nameOf(input.name);
  const description = descriptionOf(input.description ?? null);
  const startsAt = isoDate(input.startsAt, 'startsAt');
  const endsAt = isoDate(input.endsAt, 'endsAt');
  if (endsAt <= startsAt) throw new BadRequestException('endsAt must be after startsAt');
  // A window can't be set in the past; "starts now" gets a few minutes for clock differences.
  if (endsAt.getTime() <= now) throw new BadRequestException('endsAt must be in the future');
  if (startsAt.getTime() < now - PAST_DATE_GRACE_MS) throw new BadRequestException('startsAt cannot be in the past');
  const multiplierBps = multiplierOf(input.multiplierBps ?? null);
  const autoApply = flagOf(input.autoApply ?? false, 'autoApply');
  if (autoApply && multiplierBps === null)
    throw new BadRequestException('Only a campaign with a multiplier can apply on its own');
  return { name, description, startsAt, endsAt, multiplierBps, autoApply };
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

/** `COVER` or `DETAIL`, from the upload's `kind` field. */
function parseImageKind(value: unknown): CampaignImageKind {
  if (value === 'COVER' || value === 'DETAIL') return value;
  throw new BadRequestException('kind must be COVER or DETAIL');
}

/** A picture's type, told by its first bytes: never by its name or the type the browser claims. */
const IMAGE_SIGNATURES: [CampaignImageType, (data: Buffer) => boolean][] = [
  ['image/jpeg', (data) => data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff],
  [
    'image/png',
    (data) =>
      data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  ],
  [
    'image/webp',
    (data) => data.length > 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP',
  ],
];

/** The one uploaded `file`: a JPEG, PNG or WebP of up to `CAMPAIGN_IMAGE_MAX_BYTES`. */
function parseImageFile(files: unknown): { buffer: Buffer; contentType: CampaignImageType } {
  const sent = (files as { file?: { buffer?: unknown }[] } | undefined)?.file;
  const buffer = sent?.[0]?.buffer;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new BadRequestException('Send the picture as file');
  if (buffer.length > CAMPAIGN_IMAGE_MAX_BYTES) throw new BadRequestException('A picture must be 5 MB or smaller');
  const type = IMAGE_SIGNATURES.find(([, matches]) => matches(buffer))?.[0];
  if (!type) throw new BadRequestException('A picture must be a JPEG, PNG or WebP');
  return { buffer, contentType: type };
}
