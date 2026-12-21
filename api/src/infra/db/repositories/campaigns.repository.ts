import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gte, inArray, isNotNull, lt, lte, ne, sql } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { withTenant } from '../rls.js';
import { campaignImages, campaigns } from '../schema/campaigns.schema.js';
import { recordAudit } from './audit.repository.js';
import { requireNotClosing } from './organization-closures.repository.js';
import { RewardsRuleError } from './rewards.repository.js';
import { outsideRequestContext, SYSTEM_ACTOR } from '#observability/request-context.js';

export type Campaign = typeof campaigns.$inferSelect;
export type CampaignImage = typeof campaignImages.$inferSelect;

/** The most detail pictures a campaign has, besides its cover (`CAMPAIGN_MAX_DETAIL_IMAGES`). */
const MAX_DETAIL_IMAGES = 8;
/** The statuses whose pictures can still change: not ENDED or ARCHIVED. */
const PICTURES_OPEN: CampaignStatus[] = ['DRAFT', 'ACTIVE', 'PAUSED'];
export type CampaignStatus = Campaign['status'];
/** The fields an edit may set; which ones a status allows is `EDITABLE`. */
export type CampaignEdit = Partial<
  Pick<Campaign, 'name' | 'description' | 'startsAt' | 'endsAt' | 'multiplierBps' | 'autoApply'>
>;

/**
 * What can still change, by status. A DRAFT is unapproved, so everything. Once approved (ACTIVE or
 * PAUSED) its start and multiplier are the terms earns were boosted with, sealed in the audit log, so
 * they stay; its name, description, end and auto-apply can still move. ENDED and ARCHIVED are final.
 */
const EDITABLE: Partial<Record<CampaignStatus, (keyof CampaignEdit)[]>> = {
  DRAFT: ['name', 'description', 'startsAt', 'endsAt', 'multiplierBps', 'autoApply'],
  ACTIVE: ['name', 'description', 'endsAt', 'autoApply'],
  PAUSED: ['name', 'description', 'endsAt', 'autoApply'],
};

/** The statuses whose edit is the Owner's alone: the approved campaigns. */
export const OWNER_ONLY_EDIT: CampaignStatus[] = ['ACTIVE', 'PAUSED'];

/** What an Owner can do to a campaign's own status. */
export type CampaignTransition = 'activate' | 'pause' | 'resume' | 'end' | 'archive';

/** From which statuses each transition starts, and where it goes. */
const TRANSITIONS: Record<CampaignTransition, { from: CampaignStatus[]; to: CampaignStatus; audit: string }> = {
  activate: { from: ['DRAFT'], to: 'ACTIVE', audit: 'campaign.activated' },
  pause: { from: ['ACTIVE'], to: 'PAUSED', audit: 'campaign.paused' },
  resume: { from: ['PAUSED'], to: 'ACTIVE', audit: 'campaign.resumed' },
  end: { from: ['ACTIVE', 'PAUSED'], to: 'ENDED', audit: 'campaign.ended' },
  archive: { from: ['DRAFT', 'ACTIVE', 'PAUSED', 'ENDED'], to: 'ARCHIVED', audit: 'campaign.archived' },
};

/** The statuses in which a campaign applying on its own holds its window against another one. */
const AUTO_APPLY_HOLDING: CampaignStatus[] = ['ACTIVE', 'PAUSED'];

/**
 * Serializes, per organization, every change that can make a campaign apply on its own over a window
 * (activating, resuming, turning `autoApply` on, moving an end), so two at once can't both pass
 * `requireOnlyAutoApply`. Taken before the campaign's row lock, in the same order everywhere.
 */
async function lockAutoApply(tx: DrizzleDb, organizationId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`campaigns.auto_apply:${organizationId}`}, 0))`);
}

/**
 * Only one campaign applies on its own at a time: refuses (409) a campaign applying on its own, ACTIVE
 * or PAUSED, whose window from now on overlaps another such one's. A paused one keeps its window, as
 * resuming it would start it again. One whose window is over (the sweep ends it) holds nothing.
 */
async function requireOnlyAutoApply(
  tx: DrizzleDb,
  organizationId: string,
  campaign: Pick<Campaign, 'id' | 'startsAt' | 'endsAt'>,
  now: Date,
): Promise<void> {
  const from = campaign.startsAt > now ? campaign.startsAt : now;
  const [other] = await tx
    .select({ name: campaigns.name, startsAt: campaigns.startsAt, endsAt: campaigns.endsAt })
    .from(campaigns)
    .where(
      and(
        eq(campaigns.organizationId, organizationId),
        ne(campaigns.id, campaign.id),
        eq(campaigns.autoApply, true),
        inArray(campaigns.status, AUTO_APPLY_HOLDING),
        // Both ends count: an earn at exactly `endsAt` is still boosted.
        lte(campaigns.startsAt, campaign.endsAt),
        gte(campaigns.endsAt, from),
      ),
    )
    .orderBy(asc(campaigns.startsAt))
    .limit(1);
  if (other)
    throw new RewardsRuleError(
      'CONFLICT',
      `Only one campaign applies on its own at a time, and "${other.name}" does from ` +
        `${other.startsAt.toISOString()} to ${other.endsAt.toISOString()}. Turn its auto-apply off, end it, ` +
        'or choose dates that do not overlap',
    );
}

/** Campaigns one close pass ends in a transaction. */
export const CAMPAIGN_CLOSE_BATCH_SIZE = 500;
/** The statuses a campaign leaves for ENDED once its window has passed. */
const CLOSABLE_STATUSES: CampaignStatus[] = ['ACTIVE', 'PAUSED'];

/**
 * Ends up to `limit` ACTIVE or PAUSED campaigns whose `endsAt` is before `now` (OCT-343), each with
 * a `campaign.ended` audit row from the system, so the stored status never says ACTIVE for a
 * campaign that boosts nothing any more. An earn at exactly `endsAt` is still boosted, so only a
 * window that is strictly over closes. Rows another transaction holds (an Owner's transition, an
 * earn's share lock) are skipped and picked up next time, and the update repeats the status
 * condition, so two passes at once end each campaign and write its audit row once.
 */
async function closeDueCampaigns(
  tx: DrizzleDb,
  options: { limit: number; now: Date; organizationId?: string },
): Promise<number> {
  const due = await tx
    .select({ id: campaigns.id, status: campaigns.status })
    .from(campaigns)
    .where(
      and(
        inArray(campaigns.status, CLOSABLE_STATUSES),
        lt(campaigns.endsAt, options.now),
        options.organizationId ? eq(campaigns.organizationId, options.organizationId) : undefined,
      ),
    )
    .orderBy(asc(campaigns.endsAt))
    .limit(options.limit)
    .for('update', { skipLocked: true });
  if (due.length === 0) return 0;
  const before = new Map(due.map((row) => [row.id, row.status]));
  const ended = await tx
    .update(campaigns)
    .set({ status: 'ENDED', updatedAt: options.now })
    .where(and(inArray(campaigns.id, [...before.keys()]), inArray(campaigns.status, CLOSABLE_STATUSES)))
    .returning();
  for (const campaign of ended) {
    await recordAudit(tx, {
      organizationId: campaign.organizationId,
      action: 'campaign.ended',
      targetType: 'campaign',
      targetId: campaign.id,
      changes: { status: { from: before.get(campaign.id), to: 'ENDED' }, reason: 'window_ended' },
      actor: SYSTEM_ACTOR,
    });
  }
  return ended.length;
}

/**
 * Campaigns (OCT-340), always under the organization's RLS context (`withTenant`). Rule errors are
 * `RewardsRuleError`s, mapped to HTTP statuses like a voucher's.
 */
@Injectable()
export class CampaignsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async create(
    organizationId: string,
    values: Pick<Campaign, 'name' | 'description' | 'startsAt' | 'endsAt' | 'multiplierBps'> & { autoApply?: boolean },
    createdByUserId: string,
    db: DrizzleDb = this.db,
  ): Promise<Campaign> {
    return withTenant(db, organizationId, async (tx) => {
      // Closing (#19): no new campaigns.
      await requireNotClosing(tx, organizationId);
      const [campaign] = await tx
        .insert(campaigns)
        .values({ ...values, organizationId, createdByUserId })
        .returning();
      await recordAudit(tx, {
        organizationId,
        action: 'campaign.created',
        targetType: 'campaign',
        targetId: campaign.id,
        // The terms: with the activation row (who approved it, and when) and each `campaign.updated`
        // row, the sealed audit log (OCT-77) proves what each boosted earn on-chain was matched to.
        changes: {
          name: campaign.name,
          startsAt: campaign.startsAt.toISOString(),
          endsAt: campaign.endsAt.toISOString(),
          multiplierBps: campaign.multiplierBps,
          autoApply: campaign.autoApply,
        },
      });
      return campaign;
    });
  }

  /**
   * One sweep pass over every organization (`CampaignCloseWorker`): ends up to `limit` campaigns
   * whose window is over, and returns how many.
   */
  async closeDue(limit = CAMPAIGN_CLOSE_BATCH_SIZE, now = new Date()): Promise<number> {
    return this.db.transaction((tx) => closeDueCampaigns(tx, { limit, now }));
  }

  /**
   * Ends this organization's campaigns whose window is over before a read returns them, so a read
   * never shows ACTIVE or PAUSED for one that has ended, whenever the sweep last ran. It is the
   * system's change, not the reader's: it runs outside the request context.
   */
  async closeDueFor(organizationId: string, db: DrizzleDb = this.db): Promise<void> {
    await outsideRequestContext(() =>
      withTenant(db, organizationId, async (tx) => {
        const now = new Date();
        while (
          (await closeDueCampaigns(tx, { limit: CAMPAIGN_CLOSE_BATCH_SIZE, now, organizationId })) ===
          CAMPAIGN_CLOSE_BATCH_SIZE
        );
      }),
    );
  }

  /** Newest first; archived ones only when asked for. */
  async list(organizationId: string, includeArchived: boolean, db: DrizzleDb = this.db): Promise<Campaign[]> {
    return withTenant(db, organizationId, (tx) =>
      tx
        .select()
        .from(campaigns)
        .where(
          and(
            eq(campaigns.organizationId, organizationId),
            includeArchived ? undefined : ne(campaigns.status, 'ARCHIVED'),
          ),
        )
        .orderBy(desc(campaigns.createdAt), desc(campaigns.id)),
    );
  }

  /**
   * The live campaign set to apply on its own (`autoApply`) that an earn asking for it
   * (`preferAutoApply`) gets: ACTIVE, within its window. There is one at most since only one may apply
   * at a time (`requireOnlyAutoApply`); for ones that overlapped from before that, the highest
   * multiplier, then the one ending first, then the oldest.
   */
  async findAutoApplied(
    organizationId: string,
    now = new Date(),
    db: DrizzleDb = this.db,
  ): Promise<Campaign | undefined> {
    return withTenant(db, organizationId, async (tx) => {
      const [campaign] = await tx
        .select()
        .from(campaigns)
        .where(
          and(
            eq(campaigns.organizationId, organizationId),
            eq(campaigns.autoApply, true),
            eq(campaigns.status, 'ACTIVE'),
            isNotNull(campaigns.multiplierBps),
            lte(campaigns.startsAt, now),
            gte(campaigns.endsAt, now),
          ),
        )
        .orderBy(desc(campaigns.multiplierBps), asc(campaigns.endsAt), asc(campaigns.createdAt))
        .limit(1);
      return campaign;
    });
  }

  /**
   * Changes the fields `EDITABLE` allows for the campaign's status, under its row lock (so an earn's
   * share lock waits, or sees the change), with one `campaign.updated` audit row of old and new values.
   * An approved campaign (`OWNER_ONLY_EDIT`) is the Owner's alone (`isOwner` says who this is), and
   * `approvedEdit` runs under the lock once the edit is known to be valid and to change something:
   * the caller's own check (the email code), which throws to refuse. One whose window is over is
   * ended, though the sweep may not have marked it yet, so it is final too. Checks the result as a
   * whole: the window, an end still in the future, auto-apply only with a multiplier, and on an
   * approved one applying on its own, no other one at the same time (`requireOnlyAutoApply`).
   */
  async update(
    organizationId: string,
    id: string,
    edit: CampaignEdit,
    who: { isOwner: boolean; approvedEdit?: () => Promise<void> },
    db: DrizzleDb = this.db,
    now = new Date(),
  ): Promise<Campaign> {
    return withTenant(db, organizationId, async (tx) => {
      await lockAutoApply(tx, organizationId);
      const current = await this.lock(tx, organizationId, id, 'update');
      const allowed = EDITABLE[current.status];
      if (!allowed) throw new RewardsRuleError('CONFLICT', `A ${current.status} campaign can no longer be changed`);
      const approved = OWNER_ONLY_EDIT.includes(current.status);
      // Moving the end later would start it again, while the console already shows it ENDED.
      if (approved && current.endsAt < now)
        throw new RewardsRuleError('CONFLICT', 'This campaign has already ended and can no longer be changed');
      if (approved && !who.isOwner)
        throw new RewardsRuleError('FORBIDDEN', 'Only an Owner can change an approved campaign');
      const fields = Object.keys(edit) as (keyof CampaignEdit)[];
      const locked = fields.filter((field) => !allowed.includes(field));
      if (locked.length > 0)
        throw new RewardsRuleError(
          'CONFLICT',
          `An approved campaign keeps its ${locked.join(' and ')}: end it and create another to change them`,
        );
      const next = { ...current, ...edit };
      if (next.endsAt <= next.startsAt) throw new RewardsRuleError('INVALID', 'endsAt must be after startsAt');
      if (edit.endsAt !== undefined && next.endsAt <= now)
        throw new RewardsRuleError('INVALID', 'endsAt must be in the future');
      if (next.autoApply && next.multiplierBps === null)
        throw new RewardsRuleError('INVALID', 'Only a campaign with a multiplier can apply on its own');
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      const shown = (value: unknown) => (value instanceof Date ? value.toISOString() : value);
      for (const field of fields) {
        if (shown(current[field]) !== shown(next[field]))
          changes[field] = { from: shown(current[field]), to: shown(next[field]) };
      }
      if (Object.keys(changes).length === 0) return current;
      if (approved && next.autoApply && (changes.autoApply || changes.endsAt))
        await requireOnlyAutoApply(tx, organizationId, next, now);
      // Last, so a code is asked for only for an edit that is valid and changes something.
      if (approved) await who.approvedEdit?.();
      const [updated] = await tx
        .update(campaigns)
        .set({ ...edit, updatedAt: now })
        .where(eq(campaigns.id, id))
        .returning();
      await recordAudit(tx, {
        organizationId,
        action: 'campaign.updated',
        targetType: 'campaign',
        targetId: id,
        changes,
      });
      return updated;
    });
  }

  /** Another organization's campaign is not found. */
  async find(organizationId: string, id: string, db: DrizzleDb = this.db): Promise<Campaign | undefined> {
    return withTenant(db, organizationId, async (tx) => {
      const [campaign] = await tx
        .select()
        .from(campaigns)
        .where(and(eq(campaigns.organizationId, organizationId), eq(campaigns.id, id)));
      return campaign;
    });
  }

  /**
   * Moves the campaign along `TRANSITIONS` under its row lock. Activating or resuming one whose window
   * is already over is refused: it could never boost anything. Activating or resuming one applying on
   * its own is refused while another one would apply at the same time (`requireOnlyAutoApply`). The
   * first activation records the approving Owner.
   */
  async transition(
    organizationId: string,
    id: string,
    transition: CampaignTransition,
    userId: string,
    db: DrizzleDb = this.db,
  ): Promise<Campaign> {
    return withTenant(db, organizationId, async (tx) => {
      const rule = TRANSITIONS[transition];
      // Closing (#19): nothing starts or resumes boosting earns.
      if (rule.to === 'ACTIVE') {
        await requireNotClosing(tx, organizationId);
        await lockAutoApply(tx, organizationId);
      }
      const current = await this.lock(tx, organizationId, id, 'update');
      if (!rule.from.includes(current.status))
        throw new RewardsRuleError('CONFLICT', `A ${current.status} campaign cannot ${transition}`);
      const now = new Date();
      if (rule.to === 'ACTIVE' && current.endsAt <= now)
        throw new RewardsRuleError('CONFLICT', 'This campaign has already ended; end or archive it instead');
      if (rule.to === 'ACTIVE' && current.autoApply) await requireOnlyAutoApply(tx, organizationId, current, now);
      // Pausing one whose window is over would only hold it until the sweep ends it.
      if (transition === 'pause' && current.endsAt < now)
        throw new RewardsRuleError('CONFLICT', 'This campaign has already ended; end or archive it instead');
      const [updated] = await tx
        .update(campaigns)
        .set({
          status: rule.to,
          updatedAt: now,
          ...(transition === 'activate' && !current.approvedAt ? { approvedByUserId: userId, approvedAt: now } : {}),
        })
        .where(eq(campaigns.id, id))
        .returning();
      await recordAudit(tx, {
        organizationId,
        action: rule.audit,
        targetType: 'campaign',
        targetId: id,
        changes: { status: { from: current.status, to: rule.to } },
      });
      return updated;
    });
  }

  /** The pictures of these campaigns: covers first, then details in order. */
  async listImages(organizationId: string, campaignIds: string[], db: DrizzleDb = this.db): Promise<CampaignImage[]> {
    if (campaignIds.length === 0) return [];
    return withTenant(db, organizationId, (tx) =>
      tx
        .select()
        .from(campaignImages)
        .where(and(eq(campaignImages.organizationId, organizationId), inArray(campaignImages.campaignId, campaignIds)))
        .orderBy(asc(campaignImages.campaignId), asc(campaignImages.kind), asc(campaignImages.position)),
    );
  }

  /**
   * Who may change a campaign's pictures, under its row lock: either on a DRAFT, only the Owner once
   * it is approved (ACTIVE or PAUSED), and nobody once it has ENDED or is ARCHIVED.
   */
  private async lockForPictures(
    tx: DrizzleDb,
    organizationId: string,
    campaignId: string,
    isOwner: boolean,
  ): Promise<Campaign> {
    const campaign = await this.lock(tx, organizationId, campaignId, 'update');
    if (!PICTURES_OPEN.includes(campaign.status))
      throw new RewardsRuleError('CONFLICT', `A ${campaign.status} campaign's pictures can no longer be changed`);
    if (OWNER_ONLY_EDIT.includes(campaign.status) && !isOwner)
      throw new RewardsRuleError('FORBIDDEN', "Only an Owner can change an approved campaign's pictures");
    return campaign;
  }

  /**
   * Records a picture whose bytes the caller has already stored under `id`. A new cover replaces the
   * old one, whose id is returned so the caller can delete its bytes; a detail goes last, up to
   * `MAX_DETAIL_IMAGES`. Audited as `campaign.image_added`.
   */
  async addImage(
    organizationId: string,
    campaignId: string,
    image: Pick<CampaignImage, 'id' | 'kind' | 'contentType' | 'byteSize'>,
    who: { userId: string; isOwner: boolean },
    db: DrizzleDb = this.db,
  ): Promise<{ image: CampaignImage; replacedId: string | null }> {
    return withTenant(db, organizationId, async (tx) => {
      await this.lockForPictures(tx, organizationId, campaignId, who.isOwner);
      const current = await tx
        .select({ id: campaignImages.id, kind: campaignImages.kind, position: campaignImages.position })
        .from(campaignImages)
        .where(and(eq(campaignImages.organizationId, organizationId), eq(campaignImages.campaignId, campaignId)));
      let replacedId: string | null = null;
      let position = 0;
      if (image.kind === 'COVER') {
        replacedId = current.find((row) => row.kind === 'COVER')?.id ?? null;
        if (replacedId) await tx.delete(campaignImages).where(eq(campaignImages.id, replacedId));
      } else {
        const details = current.filter((row) => row.kind === 'DETAIL');
        if (details.length >= MAX_DETAIL_IMAGES)
          throw new RewardsRuleError(
            'CONFLICT',
            `A campaign has at most ${MAX_DETAIL_IMAGES} detail pictures: remove one to add another`,
          );
        position = details.reduce((last, row) => Math.max(last, row.position + 1), 0);
      }
      const [added] = await tx
        .insert(campaignImages)
        .values({ ...image, organizationId, campaignId, position, createdByUserId: who.userId })
        .returning();
      await recordAudit(tx, {
        organizationId,
        action: 'campaign.image_added',
        targetType: 'campaign',
        targetId: campaignId,
        changes: {
          imageId: added.id,
          kind: added.kind,
          contentType: added.contentType,
          byteSize: added.byteSize,
          ...(replacedId ? { replacedImageId: replacedId } : {}),
        },
      });
      return { image: added, replacedId };
    });
  }

  /** Takes a picture off the campaign, audited as `campaign.image_removed`; the caller deletes its bytes. */
  async removeImage(
    organizationId: string,
    campaignId: string,
    imageId: string,
    who: { isOwner: boolean },
    db: DrizzleDb = this.db,
  ): Promise<CampaignImage> {
    return withTenant(db, organizationId, async (tx) => {
      await this.lockForPictures(tx, organizationId, campaignId, who.isOwner);
      const [removed] = await tx
        .delete(campaignImages)
        .where(
          and(
            eq(campaignImages.organizationId, organizationId),
            eq(campaignImages.campaignId, campaignId),
            eq(campaignImages.id, imageId),
          ),
        )
        .returning();
      if (!removed) throw new RewardsRuleError('NOT_FOUND', 'Picture not found');
      await recordAudit(tx, {
        organizationId,
        action: 'campaign.image_removed',
        targetType: 'campaign',
        targetId: campaignId,
        changes: { imageId, kind: removed.kind },
      });
      return removed;
    });
  }

  /**
   * The campaign under a share lock, inside the caller's transaction, or undefined. An earn re-checks
   * its campaign this way, so a pause or end (which takes the row lock) waits for that earn to commit,
   * or the earn sees the new status.
   */
  async findLocked(tx: DrizzleDb, organizationId: string, id: string): Promise<Campaign | undefined> {
    const [campaign] = await tx
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.organizationId, organizationId), eq(campaigns.id, id)))
      .for('share');
    return campaign;
  }

  /** The campaign row, locked; call it inside the organization's `withTenant` block. */
  async lock(tx: DrizzleDb, organizationId: string, id: string, mode: 'update' | 'share'): Promise<Campaign> {
    const [campaign] = await tx
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.organizationId, organizationId), eq(campaigns.id, id)))
      .for(mode);
    if (!campaign) throw new RewardsRuleError('NOT_FOUND', 'Campaign not found');
    return campaign;
  }
}
