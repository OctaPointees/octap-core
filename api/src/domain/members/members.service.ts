import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { MemberDirectoryQuery, MemberProfile, MemberProfilePatch, PlatformPersonLookup } from '@octap/contracts';
import { customerPhoneNumber } from '#domain/identity/customer-phone.js';
import { MembersRepository } from '#infra/db/repositories/members.repository.js';
import { ConsoleAccessError, ConsoleNotFoundError } from '#infra/db/repositories/console-organizations.repository.js';
import { CreditsService } from '../credits/credits.service.js';
import { RewardsService } from '../rewards/rewards.service.js';

import { UUID_PATTERN as uuid } from '#infra/db/repositories/console-access.js';
@Injectable()
export class MembersService {
  private readonly logger = new Logger(MembersService.name);
  constructor(
    private readonly members: MembersRepository,
    private readonly credits: CreditsService,
    private readonly rewards: RewardsService,
  ) {}
  private async run<T>(action: () => Promise<T>) {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Member not found in this organization');
      throw error;
    }
  }
  list(userId: string, orgId: string, query: Record<string, unknown>) {
    return this.run(() => this.members.list(userId, orgId, directoryQuery(query)));
  }
  /**
   * Platform (System Admin): any organization's members, whatever its status, read-only, with the
   * console's filters. Each read is recorded in that organization's audit log.
   */
  platformList(userId: string, orgId: string, query: Record<string, unknown>) {
    return this.platform(() => this.members.platformList(userId, orgId, directoryQuery(query)));
  }
  /** Platform: one member of any organization, with their balance, as the console shows them. */
  platformDetail(userId: string, orgId: string, memberId: string) {
    return this.platform(() =>
      this.members.platformMember(userId, orgId, memberId, 'detail', {}, async (member) => ({
        ...member,
        balance: await this.credits.getBalance(orgId, memberId),
      })),
    );
  }
  /** Platform: one member's points history, newest first, as the console pages it. */
  platformTransactions(userId: string, orgId: string, memberId: string, query: Record<string, unknown>) {
    transactionQuery(query);
    return this.platform(() =>
      this.members.platformMember(userId, orgId, memberId, 'transactions', query, () =>
        this.credits.listTransactions(orgId, memberId, query),
      ),
    );
  }
  /**
   * Platform: find one person across OctaP by their exact email or phone number (`0912…` or `+84…`),
   * with every organization they are a member of. Never a partial search.
   */
  async platformPeople(userId: string, q: unknown): Promise<PlatformPersonLookup> {
    const text = typeof q === 'string' ? q.trim() : '';
    if (!text || text.length > 254) throw new BadRequestException('Enter an email address or a phone number');
    const match = text.includes('@') ? { email: text.toLowerCase() } : { phoneNumber: customerPhoneNumber(text) };
    const people = await this.platform(() => this.members.platformPeople(userId, match));
    // A lookup that finds no membership has no organization's audit log to go in: Core's log keeps
    // who looked and how many it found, never what was searched.
    this.logger.log(
      {
        adminId: userId,
        by: 'email' in match ? 'email' : 'phone',
        people: people.length,
        memberships: people.reduce((sum, person) => sum + person.memberships.length, 0),
      },
      'platform person lookup',
    );
    return { people };
  }
  private async platform<T>(action: () => Promise<T>) {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin access is required');
      if (error instanceof ConsoleNotFoundError)
        throw new NotFoundException(error.message || 'Member not found in this organization');
      throw error;
    }
  }
  detail(userId: string, orgId: string, memberId: string) {
    return this.run(async () => {
      const member = await this.members.detail(userId, orgId, memberId);
      return { ...member, balance: await this.credits.getBalance(orgId, memberId) };
    });
  }
  /**
   * One member's profile for the organization's server (API key, `read` scope): name, email, the
   * phone number only when the customer shared it with this business, status and level. No balance:
   * `getBalance` reads that. Another organization's member is a 404, like an unknown one.
   */
  async profile(orgId: string, memberId: string): Promise<MemberProfile> {
    const member = await this.members.profile(orgId, memberId);
    if (!member) throw new NotFoundException('Member not found in this organization');
    return member;
  }
  /**
   * The member's points history, newest first, with each row's status (PENDING until the chain
   * confirms it). Owner or Business Developer; another organization's member is a 404.
   */
  transactions(userId: string, orgId: string, memberId: string, query: Record<string, unknown>) {
    transactionQuery(query);
    return this.run(async () => {
      await this.members.detail(userId, orgId, memberId);
      return this.credits.listTransactions(orgId, memberId, query);
    });
  }
  /** Every voucher the member holds, with its status. Owner or Business Developer. */
  vouchers(userId: string, orgId: string, memberId: string) {
    return this.run(async () => {
      await this.members.detail(userId, orgId, memberId);
      return this.rewards.listMemberVouchers(orgId, memberId);
    });
  }
  patch(userId: string, orgId: string, memberId: string, input: Record<string, unknown>) {
    if (!input || !Object.keys(input).length || Object.keys(input).some((k) => !['status', 'metadata'].includes(k)))
      throw new BadRequestException('Only status and metadata may be changed');
    if (input.status !== undefined && !['ACTIVE', 'BLOCKED'].includes(String(input.status)))
      throw new BadRequestException('Invalid status');
    if (
      input.metadata !== undefined &&
      (!input.metadata ||
        typeof input.metadata !== 'object' ||
        Array.isArray(input.metadata) ||
        JSON.stringify(input.metadata).length > 4096)
    )
      throw new BadRequestException('Metadata must be an object up to 4096 characters');
    return this.run(() => this.members.patch(userId, orgId, memberId, input as MemberProfilePatch));
  }
}

/** The console's member search, checked: `limit` 1–100 (default 25), `cursor`, `q`, `status`, `levelId`. */
function directoryQuery(query: Record<string, unknown>): MemberDirectoryQuery {
  if (Object.keys(query).some((key) => !['limit', 'cursor', 'q', 'status', 'levelId'].includes(key)))
    throw new BadRequestException('Unsupported member search fields');
  const limit = query.limit === undefined ? 25 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('limit must be 1–100');
  if (query.cursor !== undefined && (typeof query.cursor !== 'string' || !uuid.test(query.cursor)))
    throw new BadRequestException('Invalid cursor');
  if (query.q !== undefined && (typeof query.q !== 'string' || query.q.length > 160))
    throw new BadRequestException('Invalid q');
  if (query.status !== undefined && !['ACTIVE', 'BLOCKED'].includes(String(query.status)))
    throw new BadRequestException('Invalid status');
  if (query.levelId !== undefined && (typeof query.levelId !== 'string' || !uuid.test(query.levelId)))
    throw new BadRequestException('Invalid levelId');
  return { ...query, limit } as MemberDirectoryQuery;
}

/** A member's points history query: `limit`, `cursor`, `from` and `to` only. */
function transactionQuery(query: Record<string, unknown>): void {
  if (Object.keys(query).some((key) => !['limit', 'cursor', 'from', 'to'].includes(key)))
    throw new BadRequestException('Only limit, cursor, from and to are supported');
}
