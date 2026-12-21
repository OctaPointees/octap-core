import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  MarketingChannel,
  MemberPortalActivity,
  SignInProfileField,
  MemberPortalActivityResponse,
  MemberPortalMarketing,
  MemberPortalProfile,
  MemberPortalProgram,
  MemberPortalProgramsResponse,
  MemberPortalVouchersResponse,
  ReversalReason,
  MemberPortalProgramRules,
  MemberPortalRules,
  ProgramRulesVersion,
} from '@octap/contracts';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { REVERSAL_REASONS_SHOWN } from '@octap/contracts';
import { CreditsService } from '#domain/credits/credits.service.js';
import { ledgerNetwork, transactionStep, voucherStatusOf } from '#domain/receipts/public-receipts.service.js';
import { isLocalOrigin } from '#domain/identity/sign-in-origins.js';
import { marketingChannelsOf } from '#domain/identity/sign-in-profile.js';
import { signReceiptToken } from '#domain/receipts/receipt-links.js';
import { MemberPortalRepository } from '#infra/db/repositories/member-portal.repository.js';

/** "Expiring soon": points ending within this many days (decided 2026-12-09). */
export const EXPIRING_SOON_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const noMembership = () => new NotFoundException('No membership matches this link');

/**
 * The member portal: one customer's own points and vouchers at each shop, side by side and never
 * added up. Another customer's membership reads exactly like one that doesn't exist. Reading the
 * portal tells no shop anything; its only writes are stopping phone sharing and turning a shop's
 * offers on or off.
 */
@Injectable()
export class MemberPortalService {
  constructor(
    private readonly repo: MemberPortalRepository,
    private readonly credits: CreditsService,
    private readonly programRules: ProgramsRepository,
  ) {}

  /** Each shop's rules as its members read them: in force, and the changes announced (role gaps). */
  private async rulesByOrganization(organizationIds: string[]): Promise<Map<string, MemberPortalProgramRules>> {
    const entries = await Promise.all(
      organizationIds.map(async (organizationId) => {
        const rules = await this.programRules.rulesOf(organizationId);
        if (!rules) return null;
        const pick = (version: ProgramRulesVersion): MemberPortalRules => ({
          earnBps: version.earnBps,
          pointValueVnd: version.pointValueVnd,
          expiryMonths: version.expiryMonths,
          expiryDays: version.expiryDays,
        });
        return [
          organizationId,
          {
            current: pick(rules.current),
            upcoming: rules.upcoming.map((version) => ({ ...pick(version), effectiveAt: version.effectiveAt })),
          },
        ] as const;
      }),
    );
    return new Map(entries.filter((entry) => entry !== null));
  }

  async profile(endUserId: string): Promise<MemberPortalProfile> {
    const user = (await this.repo.activeCustomer(endUserId))!;
    return {
      displayName: user.displayName,
      email: user.email,
      avatarUrl: user.avatarUrl,
      phoneNumber: user.phoneVerifiedAt ? user.phoneNumber : null,
    };
  }

  async programs(endUserId: string, nowMs = Date.now()): Promise<MemberPortalProgramsResponse> {
    const memberships = await this.repo.memberships(endUserId);
    const ids = memberships.map((membership) => membership.membershipId);
    const [lastActivity, expiring, rules] = await Promise.all([
      this.repo.lastActivity(ids),
      this.repo.expiring(ids, nowMs, nowMs + EXPIRING_SOON_DAYS * DAY_MS),
      this.rulesByOrganization([...new Set(memberships.map((membership) => membership.organizationId))]),
    ]);
    const network = ledgerNetwork();
    const shared = await this.repo.sharedOrigins(
      memberships.flatMap((membership) => membership.signInOrigins.filter((origin) => !isLocalOrigin(origin))),
    );
    // The shop's own public website: never a local one (stores list localhost for development), nor
    // one another organization also lists (old data from before one website per organization).
    const websiteOf = (origins: string[]) =>
      origins.find((origin) => !isLocalOrigin(origin) && !shared.has(origin)) ?? null;
    const programs = memberships.map((membership): MemberPortalProgram => {
      const open = membership.shopStatus === 'ACTIVE';
      return {
        membershipId: membership.membershipId,
        shop: {
          name: membership.shopName,
          logoUrl: membership.logoUrl,
          // Verified only once the business's identity check (KYB) reports it; it doesn't exist yet.
          verifiedBusiness: false,
          websiteUrl: open ? websiteOf(membership.signInOrigins) : null,
          // Suspended: paused, the points kept for when it's back (OCT-439 D6). Archived: closed.
          status: open ? 'ACTIVE' : membership.shopStatus === 'SUSPENDED' ? 'PAUSED' : 'CLOSED',
          // Closing (#19): the member sees when, to use what they hold first.
          closesAt: open && membership.closesAt ? membership.closesAt.toISOString() : null,
        },
        points: membership.points,
        pointsOnTheWay: membership.pointsOnTheWay,
        pointValueVnd: membership.pointValueVnd,
        levelName: membership.levelName,
        expiring: expiring
          .filter((bucket) => bucket.membershipId === membership.membershipId)
          .map((bucket) => ({ points: bucket.points, expiresAt: new Date(bucket.expiresAtMs).toISOString() })),
        sharesPhone: membership.sharesPhone,
        marketing: marketingOf(membership),
        lastActivityAt: (lastActivity.get(membership.membershipId) ?? membership.joinedAt).toISOString(),
        chain: { network, creditAccountId: membership.creditAccountId },
        rules: rules.get(membership.organizationId) ?? null,
      };
    });
    programs.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    return { programs };
  }

  async activity(
    endUserId: string,
    membershipId: string,
    query: { before?: unknown; limit?: unknown },
  ): Promise<MemberPortalActivityResponse> {
    const membership = await this.membershipOf(endUserId, membershipId);
    // A purchase too small to earn a point isn't listed (P5): the customer gained nothing, and the
    // shop still has the order.
    const page = await this.credits.listTransactions(
      membership.organizationId,
      membershipId,
      { limit: query.limit, cursor: query.before },
      { hideZeroEarns: true },
    );
    const details = await this.repo.lineDetails(page.items.map((item) => item.id));
    const links = receiptLinksOn();
    return {
      items: page.items.map((item): MemberPortalActivity => {
        const detail = details.get(item.id);
        const step = transactionStep(item, detail?.reversedType ?? null, detail?.unrecognised ?? null);
        const bonus = detail?.levelName && detail.levelBonusPoints > 0;
        return {
          transactionId: item.id,
          disputable: item.transactionType === 'REDEEM' && item.status === 'CONFIRMED',
          kind: step.kind,
          points: step.points,
          at: step.at,
          purchaseVnd: item.transactionType === 'EARN' ? (item.purchaseAmount ?? null) : null,
          // Only a purchase's reference is the shop's order number. Elsewhere it is internal (a POS
          // spend's or a voucher claim's chain reference) or the staff's own note (a reversal's reason).
          orderReference: item.transactionType === 'EARN' ? (item.receiptReference ?? null) : null,
          levelBonus: bonus ? { levelName: detail.levelName!, points: detail.levelBonusPoints } : null,
          reversalReason: item.transactionType === 'REVERSAL' ? shownReversalReason(detail?.reasonCode ?? null) : null,
          ledger: step.ledger,
          ...(item.status === 'AWAITING_BUDGET' ? { awaitingBudget: true as const } : {}),
          receiptPath: links ? `/r/t/${signReceiptToken(item.id)}` : null,
        };
      }),
      nextCursor: page.nextCursor,
    };
  }

  async vouchers(endUserId: string): Promise<MemberPortalVouchersResponse> {
    const rows = await this.repo.vouchers(endUserId);
    return {
      vouchers: rows.map((row) => ({
        voucherOwnershipId: row.id,
        disputable: row.status === 'REDEEMED' && !row.replaced,
        membershipId: row.membershipId,
        shopName: row.shopName,
        title: row.title,
        description: row.description,
        status: voucherStatusOf(row),
        expiresAt: row.expiresAt?.toISOString() ?? null,
        serialCode: row.serialCode,
        receiptPath: `/r/${row.serialCode}`,
      })),
    };
  }

  /** Idempotent: sharing that is already off stays off, and nothing more is recorded. */
  async stopSharingPhone(endUserId: string, membershipId: string): Promise<void> {
    if (!UUID.test(membershipId) || !(await this.repo.stopSharingPhone(endUserId, membershipId))) throw noMembership();
  }

  /**
   * Turns one channel's offers from one shop on or off. Withdrawing always works; agreeing only on a
   * channel the shop asks about. Setting what is already set answers the same and records nothing.
   */
  async setMarketing(
    endUserId: string,
    membershipId: string,
    body: { channel?: unknown; consent?: unknown },
  ): Promise<MemberPortalMarketing> {
    if (!UUID.test(membershipId)) throw noMembership();
    const channel = body.channel as MarketingChannel;
    if (!(MARKETING_CHANNELS as readonly unknown[]).includes(channel))
      throw new BadRequestException(`channel must be ${MARKETING_CHANNELS.join(', ')}.`);
    if (typeof body.consent !== 'boolean') throw new BadRequestException('consent must be true or false.');
    const result = await this.repo.setMarketing(endUserId, membershipId, channel, body.consent);
    if (result === 'NOT_MEMBER') throw noMembership();
    if (result === 'NOT_ASKED')
      throw new BadRequestException("This shop doesn't send offers on this channel, so it can't be turned on.");
    const [membership] = await this.repo.memberships(endUserId, membershipId);
    return { membershipId, marketing: marketingOf(membership!) };
  }

  private async membershipOf(endUserId: string, membershipId: string) {
    if (!UUID.test(membershipId)) throw noMembership();
    const [membership] = await this.repo.memberships(endUserId, membershipId);
    if (!membership) throw noMembership();
    return membership;
  }
}

/** Receipt links need their key; without it the lines simply have none. */
function receiptLinksOn(): boolean {
  return !!process.env.RECEIPT_LINK_KEY?.trim();
}

const MARKETING_CHANNELS: readonly MarketingChannel[] = ['EMAIL', 'SMS', 'ZALO'];

/** What the customer agreed to at one shop, and the channels that shop asks about. */
function marketingOf(membership: {
  signInProfileFields: string[];
  marketingEmail: boolean;
  marketingSms: boolean;
  marketingZalo: boolean;
}): MemberPortalMarketing['marketing'] {
  return {
    email: membership.marketingEmail,
    sms: membership.marketingSms,
    zalo: membership.marketingZalo,
    channels: marketingChannelsOf(membership.signInProfileFields as SignInProfileField[]),
  };
}

/** A reversal's reason the member is told (`REVERSAL_REASONS_SHOWN`), or null: `OTHER` and the note stay the shop's. */
function shownReversalReason(code: string | null): ReversalReason | null {
  return (REVERSAL_REASONS_SHOWN as readonly string[]).includes(code ?? '') ? (code as ReversalReason) : null;
}
