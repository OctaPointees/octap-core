import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, inArray, ne } from 'drizzle-orm';
import { SLUG_REDIRECT_DAYS, type ResolvedOrganization } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizations, organizationSlugHistory } from '../schema/organizations.schema.js';

const DAY_MS = 86_400_000;

/**
 * The slugs in `candidates` that are taken: some organization's current slug, or an old slug still
 * redirecting (OCT-367). `exceptOrganizationId`'s own old slugs don't count, so an organization can
 * take one of them back. Read as the connection owner, on the caller's `db` or `tx`.
 */
export async function takenSlugs(
  db: DrizzleDb,
  candidates: string[],
  exceptOrganizationId?: string,
): Promise<Set<string>> {
  if (!candidates.length) return new Set();
  const current = await db
    .select({ slug: organizations.slug })
    .from(organizations)
    .where(inArray(organizations.slug, candidates));
  const redirecting = await db
    .select({ slug: organizationSlugHistory.slug })
    .from(organizationSlugHistory)
    .where(
      and(
        inArray(organizationSlugHistory.slug, candidates),
        gt(organizationSlugHistory.redirectUntil, new Date()),
        exceptOrganizationId ? ne(organizationSlugHistory.organizationId, exceptOrganizationId) : undefined,
      ),
    );
  return new Set([...current, ...redirecting].map((row) => row.slug));
}

/**
 * Moves an organization to `newSlug` on the caller's `tx`, keeping `oldSlug` as a redirect for
 * `SLUG_REDIRECT_DAYS` days. Taking back one of its own old slugs drops that redirect. The caller
 * checks the new slug's rules and availability first, in the same transaction.
 */
export async function renameSlug(
  tx: DrizzleDb,
  params: { organizationId: string; oldSlug: string; newSlug: string },
): Promise<{ redirectUntil: Date }> {
  const redirectUntil = new Date(Date.now() + SLUG_REDIRECT_DAYS * DAY_MS);
  await tx.delete(organizationSlugHistory).where(eq(organizationSlugHistory.slug, params.newSlug));
  await tx
    .update(organizations)
    .set({ slug: params.newSlug, updatedAt: new Date() })
    .where(eq(organizations.id, params.organizationId));
  // An expired redirect for the old slug may still be on file: replace it.
  await tx
    .insert(organizationSlugHistory)
    .values({ slug: params.oldSlug, organizationId: params.organizationId, redirectUntil })
    .onConflictDoUpdate({
      target: organizationSlugHistory.slug,
      set: { organizationId: params.organizationId, redirectUntil, createdAt: new Date() },
    });
  return { redirectUntil };
}

/** Slug lookups (OCT-367): availability, and resolving a slug to an active organization. */
@Injectable()
export class OrganizationSlugsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  taken(candidates: string[]): Promise<Set<string>> {
    return takenSlugs(this.db, candidates);
  }

  /**
   * The active organization with this slug, or the one that was renamed away from it in the last
   * `SLUG_REDIRECT_DAYS` days, with `redirectTo` its current slug. `null` otherwise.
   */
  async resolve(slug: string): Promise<ResolvedOrganization | null> {
    const columns = { organizationId: organizations.id, name: organizations.name, slug: organizations.slug };
    const [current] = await this.db
      .select(columns)
      .from(organizations)
      .where(and(eq(organizations.slug, slug), eq(organizations.status, 'ACTIVE')));
    if (current) return current;
    const [renamed] = await this.db
      .select(columns)
      .from(organizationSlugHistory)
      .innerJoin(organizations, eq(organizations.id, organizationSlugHistory.organizationId))
      .where(
        and(
          eq(organizationSlugHistory.slug, slug),
          gt(organizationSlugHistory.redirectUntil, new Date()),
          eq(organizations.status, 'ACTIVE'),
        ),
      );
    return renamed ? { ...renamed, redirectTo: renamed.slug } : null;
  }
}
