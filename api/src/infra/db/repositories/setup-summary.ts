import { and, count, eq, sql, type SQL } from 'drizzle-orm';
import {
  CONSOLE_SETUP_ITEMS,
  type ConsoleSetupItem,
  type ConsoleSetupItemKey,
  type ConsoleSetupSummary,
  type LicenseFeature,
  type LicenseTier,
} from '@octap/contracts';
import type { DrizzleDb } from '../postgres.provider.js';
import { withTenant } from '../rls.js';
import { organizationMemberships } from '../schema/auth.schema.js';
import { campaigns } from '../schema/campaigns.schema.js';
import { licensePlans } from '../schema/licensing.schema.js';
import { membershipLevels } from '../schema/membership.schema.js';
import { apiCredentials } from '../schema/organizations.schema.js';
import { programs } from '../schema/programs.schema.js';
import { vouchers } from '../schema/rewards.schema.js';
import { webhookEndpoints } from '../schema/webhooks.schema.js';
import { licenseInForce } from './license-enforcement.js';

/** The license feature an item needs, for the items a plan can leave out. */
const FEATURE_OF: Partial<Record<ConsoleSetupItemKey, LicenseFeature>> = {
  webhook: 'webhooks',
  membershipLevels: 'membership.levels',
};

const TIER_RANK: Record<LicenseTier, number> = { TRIAL: 0, STARTER: 1, GROWTH: 2, ENTERPRISE: 3 };

type AnyTable =
  | typeof programs
  | typeof apiCredentials
  | typeof webhookEndpoints
  | typeof membershipLevels
  | typeof vouchers
  | typeof campaigns;

/**
 * What the organization has set up so far, for the console's "Get started" strip. An item is done
 * once the organization has ever had one: a key, an endpoint, a level, a voucher or a campaign (a
 * revoked key or a disabled endpoint still counts), its points rules live, someone besides the founder in
 * the team, or a sign-in origin. Each says whether the license in force includes it (Core's own rule:
 * no license limits nothing) and, if not, the lowest plan on sale that does.
 */
export async function readSetupSummary(
  tx: DrizzleDb,
  organization: { id: string; signInOrigins: string[] },
  now = new Date(),
): Promise<ConsoleSetupSummary> {
  const organizationId = organization.id;
  // One small "is there any" read per table, under the tenant so row-level security applies.
  const used = await withTenant(tx, organizationId, async (db) => {
    const any = async (table: AnyTable, ...where: SQL[]) =>
      (
        await db
          .select({ one: sql<number>`1` })
          .from(table)
          .where(and(eq(table.organizationId, organizationId), ...where))
          .limit(1)
      ).length > 0;
    return {
      pointsRules: await any(programs, eq(programs.status, 'ACTIVE')),
      apiKey: await any(apiCredentials),
      webhook: await any(webhookEndpoints),
      membershipLevels: await any(membershipLevels),
      voucher: await any(vouchers),
      campaign: await any(campaigns),
    };
  });
  // Memberships are read as the caller's access transaction reads them, outside the tenant.
  const [team] = await tx
    .select({ n: count() })
    .from(organizationMemberships)
    .where(
      and(eq(organizationMemberships.organizationId, organizationId), eq(organizationMemberships.status, 'ACTIVE')),
    );
  const done: Record<ConsoleSetupItemKey, boolean> = {
    pointsRules: used.pointsRules,
    apiKey: used.apiKey,
    webhook: used.webhook,
    membershipLevels: used.membershipLevels,
    voucher: used.voucher,
    campaign: used.campaign,
    team: (team?.n ?? 0) > 1,
    signInOrigin: organization.signInOrigins.length > 0,
  };

  const license = await licenseInForce(tx, organizationId, now);
  const offered = license
    ? (
        await tx
          .select({ tier: licensePlans.tier, entitlements: licensePlans.entitlements })
          .from(licensePlans)
          .where(and(eq(licensePlans.active, true), eq(licensePlans.purchasable, true)))
      ).sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier])
    : [];
  const items: ConsoleSetupItem[] = CONSOLE_SETUP_ITEMS.map((key) => {
    const feature = FEATURE_OF[key];
    const included = !feature || !license || license.entitlements.features.includes(feature);
    return {
      key,
      done: done[key],
      included,
      upgradeTo: included
        ? null
        : (offered.find((plan) => plan.entitlements.features.includes(feature!))?.tier ?? null),
    };
  });
  return { items };
}
