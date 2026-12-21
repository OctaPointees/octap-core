import { describe, expect, it, vi } from 'vitest';
import { ConsoleCampaignsService } from '#domain/rewards/campaigns.service.js';
import type { CampaignsRepository } from '#infra/db/repositories/campaigns.repository.js';
import type { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import type { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import type { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';

const CAMPAIGN = {
  id: 'campaign-1',
  organizationId: 'org-1',
  name: 'Weekend 2x',
  description: null,
  status: 'ACTIVE',
  startsAt: new Date('2026-12-01T00:00:00Z'),
  endsAt: new Date('2026-12-31T00:00:00Z'),
  multiplierBps: 20_000,
  autoApply: false,
  createdByUserId: 'user-1',
  approvedByUserId: 'user-1',
  approvedAt: new Date('2026-12-01T00:00:00Z'),
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
};

/** The service over stubs: the repository runs the approved-campaign check, as it does under the lock. */
function service(approved = true) {
  const update = vi.fn(
    async (_org: string, _id: string, _edit: unknown, who: { approvedEdit?: () => Promise<void> }) => {
      if (approved) await who.approvedEdit?.();
      return CAMPAIGN;
    },
  );
  const organizations = {
    withEditorAccess: async (_user: string, _org: string, action: (tx: unknown, role: string) => unknown) =>
      action('tx', 'OWNER'),
  } as unknown as ConsoleOrganizationsRepository;
  return new ConsoleCampaignsService(
    organizations,
    { update } as unknown as CampaignsRepository,
    {} as RewardsRepository,
    {} as ProgramsRepository,
  );
}

describe('editing an approved campaign is made in the console only', () => {
  it('lets the Owner edit it in the console, with no email code (2026-12-22)', async () => {
    await expect(
      service().update('user-1', 'org-1', 'campaign-1', { autoApply: true }, { throughAi: false }),
    ).resolves.toMatchObject({ id: 'campaign-1' });
  });

  it('refuses an MCP host or the dashboard assistant, naming no code', async () => {
    const refused = await service()
      .update('user-1', 'org-1', 'campaign-1', { endsAt: '2026-12-20T00:00:00Z' }, { throughAi: true })
      .catch((error) => error);
    expect(refused.getStatus()).toBe(403);
    expect(refused.message).toBe(
      "Editing an approved campaign can't be done through an AI app. Do it in the OctaP console.",
    );
  });

  it('lets an AI app edit a DRAFT: the repository runs the check only for an approved campaign', async () => {
    await expect(
      service(false).update('user-1', 'org-1', 'campaign-1', { name: 'Tết' }, { throughAi: true }),
    ).resolves.toMatchObject({ id: 'campaign-1' });
  });
});
