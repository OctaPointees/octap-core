import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import {
  normalizeSlug,
  slugCandidates,
  slugProblem,
  type OrganizationSlugCheck,
  type ResolvedOrganization,
} from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { checkRateLimit } from '#infra/auth/rate-limit.util.js';
import { OrganizationSlugsRepository } from '#infra/db/repositories/organization-slugs.repository.js';

/** Checks one person may make a minute: enough to type, too few to list every organization. */
export const SLUG_CHECK_RATE_LIMIT_PER_MINUTE = 30;
const SUGGESTIONS = 3;
const NAME_MAX = 160;

/** Suffixes for a taken name: short numbers first, then two random ones in case those are taken too. */
const suffixes = () => ['2', '3', '4', '5', randomBytes(2).toString('hex'), randomBytes(2).toString('hex')];

/**
 * Organization slugs (OCT-367): whether a slug is free, slugs to suggest from a business name, and
 * resolving one, renamed ones included. The rules themselves are `slugProblem` in `@octap/contracts`,
 * shared with the application and a rename.
 */
@Injectable()
export class OrganizationSlugsService {
  constructor(
    private readonly slugs: OrganizationSlugsRepository,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async check(userId: string, query: Record<string, unknown>): Promise<OrganizationSlugCheck> {
    const unknown = Object.keys(query).filter((key) => key !== 'slug' && key !== 'name');
    if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
    const { slug: rawSlug, name } = query;
    if (rawSlug !== undefined && typeof rawSlug !== 'string') throw new BadRequestException('slug must be text');
    if (name !== undefined && (typeof name !== 'string' || name.length > NAME_MAX))
      throw new BadRequestException(`name must be text of at most ${NAME_MAX} characters`);
    if (rawSlug === undefined && name === undefined) throw new BadRequestException('Give a slug, a name, or both');

    const limit = await checkRateLimit(this.redis, `slug-check:${userId}`, SLUG_CHECK_RATE_LIMIT_PER_MINUTE);
    if (limit === 'exceeded')
      throw new HttpException('Too many slug checks; wait a minute and try again', HttpStatus.TOO_MANY_REQUESTS);
    if (limit === 'unavailable')
      throw new ServiceUnavailableException('Rate limiting is temporarily unavailable; refusing to fail open');

    const slug = rawSlug === undefined ? null : normalizeSlug(rawSlug);
    const problem = slug === null ? null : slugProblem(slug);
    const candidates = typeof name === 'string' ? slugCandidates(name, suffixes()) : [];
    const lookup = [...candidates, ...(slug !== null && !problem ? [slug] : [])];
    const taken = await this.slugs.taken(lookup);

    const reason = slug === null ? null : (problem ?? (taken.has(slug) ? 'TAKEN' : null));
    return {
      slug,
      available: slug !== null && reason === null,
      reason,
      suggestions: candidates.filter((candidate) => !taken.has(candidate)).slice(0, SUGGESTIONS),
    };
  }

  /** The organization a slug names, normalized first: `My-Shop` resolves like `my-shop`. */
  async resolve(rawSlug: string): Promise<ResolvedOrganization | null> {
    const slug = normalizeSlug(rawSlug);
    if (slugProblem(slug) === 'INVALID') throw new BadRequestException('Invalid organization slug');
    return this.slugs.resolve(slug);
  }
}
