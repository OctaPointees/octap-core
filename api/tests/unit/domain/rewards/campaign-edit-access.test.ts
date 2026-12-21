import { describe, expect, it, vi } from 'vitest';
import { CampaignImageStore } from '#infra/clients/campaign-images/campaign-image-store.js';
import { ConsoleCampaignsService } from '#domain/rewards/campaigns.service.js';
import type { ConsoleEmailCodeService } from '#domain/identity/console-email-code.service.js';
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
function service(codeOpen: boolean, approved = true) {
  const isOpen = vi.fn(async () => codeOpen);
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
  return {
    campaigns: new ConsoleCampaignsService(
      organizations,
      { update, listImages: async () => [] } as unknown as CampaignsRepository,
      {} as RewardsRepository,
      {} as ProgramsRepository,
      { isOpen } as unknown as ConsoleEmailCodeService,
      {} as CampaignImageStore,
    ),
    isOpen,
    update,
  };
}

const holder = { identity: { user: { id: 'user-1' } }, sessionId: 'session-1' } as never;

describe('editing an approved campaign needs the email code, and never goes through an AI app', () => {
  it('lets the Owner edit with a code checked', async () => {
    const { campaigns, isOpen } = service(true);
    await expect(
      campaigns.update('user-1', 'org-1', 'campaign-1', { autoApply: true }, { holder, throughAi: false }),
    ).resolves.toMatchObject({ id: 'campaign-1' });
    expect(isOpen).toHaveBeenCalledWith(holder, 'org-1');
  });

  it('asks the console for a code without one (EMAIL_CODE_REQUIRED)', async () => {
    const { campaigns } = service(false);
    await expect(
      campaigns.update(
        'user-1',
        'org-1',
        'campaign-1',
        { endsAt: '2026-12-20T00:00:00Z' },
        { holder, throughAi: false },
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'EMAIL_CODE_REQUIRED', message: expect.stringMatching(/^Editing an approved campaign/) },
    });
  });

  it('refuses an MCP host or the dashboard assistant, even with a code open', async () => {
    const { campaigns, isOpen } = service(true);
    await expect(
      campaigns.update('user-1', 'org-1', 'campaign-1', { autoApply: true }, { holder, throughAi: true }),
    ).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/can't be done through an AI app/) });
    expect(isOpen).not.toHaveBeenCalled();
  });

  it('asks nothing for a DRAFT: the repository runs the check only for an approved campaign', async () => {
    const { campaigns, isOpen } = service(false, false);
    await expect(
      campaigns.update('user-1', 'org-1', 'campaign-1', { name: 'Tết' }, { holder, throughAi: true }),
    ).resolves.toMatchObject({ id: 'campaign-1' });
    expect(isOpen).not.toHaveBeenCalled();
  });
});
