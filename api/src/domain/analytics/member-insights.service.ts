import { BadRequestException, Injectable } from '@nestjs/common';
import type { MemberSegment, MemberSegmentPage, TopMembers, TopMembersMetric } from '@octap/contracts';
import { MemberInsightsRepository } from '#infra/db/repositories/member-insights.repository.js';
import { allowOnly, integer, oneOf, parseRange } from './analytics-query.js';
import { ProgramAnalyticsService } from './program-analytics.service.js';

const METRICS: TopMembersMetric[] = ['earned', 'redeemed', 'transactions', 'balance'];
const SEGMENTS: MemberSegment[] = ['never_redeemed', 'inactive', 'new'];
const MAX_ROWS = 50;

/**
 * Which members, for a program's Owner and Business Developers (OCT-376): who is on top, and who is
 * in a segment. See `member-insights.ts` in `@octap/contracts` for what each figure means.
 */
@Injectable()
export class MemberInsightsService {
  constructor(
    private readonly analytics: ProgramAnalyticsService,
    private readonly members: MemberInsightsRepository,
  ) {}

  async topMembers(userId: string, organizationId: string, input: Record<string, unknown>): Promise<TopMembers> {
    allowOnly(input, ['metric', 'from', 'to', 'limit']);
    const range = parseRange(input);
    const metric = oneOf(input.metric, 'metric', METRICS, 'transactions');
    const limit = integer(input.limit, 'limit', 10, 1, MAX_ROWS);
    const items = await this.analytics.withMemberAccess(userId, organizationId, (tx) =>
      this.members.topMembers(tx, organizationId, range, { metric, limit }),
    );
    return { from: range.from.toISOString(), to: range.to.toISOString(), metric, items };
  }

  async segment(userId: string, organizationId: string, input: Record<string, unknown>): Promise<MemberSegmentPage> {
    allowOnly(input, ['segment', 'from', 'to', 'page', 'limit']);
    if (input.segment === undefined) throw new BadRequestException(`segment must be one of ${SEGMENTS.join(', ')}`);
    const range = parseRange(input);
    const segment = oneOf(input.segment, 'segment', SEGMENTS, 'new');
    const page = integer(input.page, 'page', 1, 1, 10_000);
    const limit = integer(input.limit, 'limit', 20, 1, MAX_ROWS);
    const found = await this.analytics.withMemberAccess(userId, organizationId, (tx) =>
      this.members.segment(tx, organizationId, range, { segment, page, limit }),
    );
    return { from: range.from.toISOString(), to: range.to.toISOString(), segment, ...found, page, limit };
  }
}
