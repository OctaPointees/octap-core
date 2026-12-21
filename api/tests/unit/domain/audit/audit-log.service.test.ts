import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { AuditLogService } from '#domain/audit/audit-log.service.js';
import type { AuditQuery, AuditRepository } from '#infra/db/repositories/audit.repository.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import type { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import type { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { stub } from '../../../helpers/stub.js';
import { buildLoyaltyTransaction } from '../../../helpers/fixtures.js';

const ORG = 'org-1';

function setup(denied = false, role: 'OWNER' | 'BUSINESS_DEVELOPER' = 'OWNER') {
  const page = vi.fn<(tx: unknown, org: string, q: AuditQuery, limit: number, cursor?: string) => Promise<unknown>>(
    async () => ({
      rows: [
        {
          id: 'a1',
          sequence: 7,
          organizationId: ORG,
          occurredAt: new Date('2026-11-26T00:00:00Z'),
          actorType: 'USER',
          actorId: 'u1',
          actorLabel: 'Owner One',
          action: 'api_key.revoked',
          targetType: 'api_key',
          targetId: 'k1',
          requestId: 'r1',
          changes: null,
        },
      ],
      nextCursor: 'a1',
    }),
  );
  const withEditorAccess = vi.fn(
    async (_u: string, _o: string, action: (tx: unknown, role: 'OWNER' | 'BUSINESS_DEVELOPER') => Promise<unknown>) => {
      if (denied) throw new ConsoleAccessError();
      return action({}, role);
    },
  );
  return {
    page,
    withEditorAccess,
    service: new AuditLogService(
      stub<ConsoleOrganizationsRepository>({ withEditorAccess }),
      stub<AuditRepository>({ page }),
      stub<CreditsRepository>({ findTransactionsWithLedger: async () => [] }),
    ),
  };
}

describe('AuditLogService', () => {
  it('reads everything for the Owner and maps rows', async () => {
    const { service, withEditorAccess, page } = setup();
    const cursor = '00000000-0000-4000-8000-000000000009';
    const result = await service.list('u', ORG, { action: 'api_key.', limit: '10', cursor });
    expect(withEditorAccess).toHaveBeenCalledWith('u', ORG, expect.any(Function));
    expect(page).toHaveBeenCalledWith({}, ORG, { action: 'api_key.' }, 10, cursor);
    expect(result).toEqual({
      items: [
        {
          id: 'a1',
          occurredAt: '2026-11-26T00:00:00.000Z',
          actor: { type: 'USER', id: 'u1', label: 'Owner One' },
          action: 'api_key.revoked',
          target: { type: 'api_key', id: 'k1' },
          requestId: 'r1',
          changes: null,
          transactionNow: null,
        },
      ],
      nextCursor: 'a1',
    });
  });

  it('limits a Business Developer to the integration targets, without staff emails, whatever the query asks (OCT-433)', async () => {
    const { service, page } = setup(false, 'BUSINESS_DEVELOPER');
    await service.list('u', ORG, { action: 'api_key.' });
    await service.list('u', ORG, { targetType: 'webhook_endpoint' });
    expect(page.mock.calls.map((call) => call[2])).toEqual([
      {
        action: 'api_key.',
        targetTypes: ['api_key', 'webhook_endpoint', 'webhook_delivery', 'sandbox'],
        hideActorEmails: true,
      },
      {
        targetType: 'webhook_endpoint',
        targetTypes: ['api_key', 'webhook_endpoint', 'webhook_delivery', 'sandbox'],
        hideActorEmails: true,
      },
    ]);
  });

  it.each(['member', 'invitation', 'organization'])(
    'is a 403 for a Business Developer asking for targetType %s',
    async (targetType) => {
      const { service, page } = setup(false, 'BUSINESS_DEVELOPER');
      await expect(service.list('u', ORG, { targetType })).rejects.toBeInstanceOf(ForbiddenException);
      expect(page).not.toHaveBeenCalled();
    },
  );

  it('is a 403 for anyone without an active Owner or Developer membership', async () => {
    await expect(setup(true).service.list('u', ORG, {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each([
    [{ limit: '0' }],
    [{ cursor: 'abc' }],
    [{ cursor: '9' }],
    [{ from: 'Nov 1 2026' }],
    [{ from: '2026-11-01T00:00:00' }],
    [{ actorType: 'ROBOT' }],
    [{ actorId: 'nope' }],
    [{ from: 'yesterday' }],
    [{ from: '2026-11-02T00:00:00Z', to: '2026-11-01T00:00:00Z' }],
    [{ action: 'x'.repeat(101) }],
    [{ sort: 'asc' }],
  ])('rejects %j with 400 before reading', async (input) => {
    const { service, page } = setup();
    await expect(service.list('u', ORG, input)).rejects.toBeInstanceOf(BadRequestException);
    expect(page).not.toHaveBeenCalled();
  });
  it('shows how a points transaction stands now next to its row, which stays as recorded', async () => {
    const TX = '22222222-2222-4222-8222-222222222222';
    const reservedAt = new Date('2026-12-20T11:36:57Z');
    const page = vi.fn(async () => ({
      rows: [
        {
          id: 'a2',
          sequence: 8,
          organizationId: ORG,
          occurredAt: reservedAt,
          actorType: 'CREDENTIAL',
          actorId: 'k1',
          actorLabel: 'Store backend',
          action: 'credits.redemption.accepted',
          targetType: 'loyalty_transaction',
          targetId: TX,
          requestId: 'r2',
          changes: { pointsAmount: 200 },
        },
      ],
      nextCursor: null,
    }));
    const findTransactionsWithLedger = vi.fn(async () => [
      {
        row: buildLoyaltyTransaction({ id: TX, transactionType: 'REDEEM', status: 'PENDING' }),
        digest: null,
        confirmedAt: null,
        command: {
          status: 'PENDING',
          suiTxDigest: null,
          updatedAt: reservedAt,
          confirmedAt: null,
          commandType: 'CREDIT_POS_REDEEM_RESERVE',
          createdAt: reservedAt,
        },
      },
    ]);
    const service = new AuditLogService(
      stub<ConsoleOrganizationsRepository>({
        withEditorAccess: async (_u: string, _o: string, action: (tx: unknown, role: string) => unknown) =>
          action({}, 'OWNER'),
      }),
      stub<AuditRepository>({ page }),
      stub<CreditsRepository>({ findTransactionsWithLedger }),
    );

    const [entry] = (await service.list('u', ORG, {})).items;

    expect(findTransactionsWithLedger).toHaveBeenCalledWith(ORG, [TX]);
    expect(entry.changes).toEqual({ pointsAmount: 200 });
    expect(entry.transactionNow).toEqual({
      transactionId: TX,
      transactionType: 'REDEEM',
      status: 'PENDING',
      failureCode: null,
      waiting: {
        reason: 'CUSTOMER',
        since: reservedAt.toISOString(),
        confirmBy: '2026-12-20T11:46:57.000Z',
        releasableFrom: '2026-12-20T12:06:57.000Z',
      },
    });
  });
});
