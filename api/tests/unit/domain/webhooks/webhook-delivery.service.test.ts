import { describe, expect, it, vi } from 'vitest';
import { WebhookDeliveryService } from '#domain/webhooks/webhook-delivery.service.js';
import type { WebhooksRepository } from '#infra/db/repositories/webhooks.repository.js';
import { stub } from '../../../helpers/stub.js';

describe('WebhookDeliveryService.list / replay', () => {
  it('lists the organization’s deliveries', async () => {
    const listDeliveries = vi.fn(async () => [{ id: 'dlv-1' }]);
    const service = new WebhookDeliveryService(stub<WebhooksRepository>({ listDeliveries }));

    expect(await service.list('org-1')).toEqual([{ id: 'dlv-1' }]);
    expect(listDeliveries).toHaveBeenCalledWith('org-1', undefined, undefined);
  });

  it('replay only works on a DEAD_LETTER delivery of the same org, and keeps its id', async () => {
    const deadLetter = { id: 'dlv-1', organizationId: 'org-1', status: 'DEAD_LETTER' };
    const service = new WebhookDeliveryService(
      stub<WebhooksRepository>({
        findDeliveryForOrganization: async (orgId: string, id: string) =>
          orgId === 'org-1' && id === 'dlv-1' ? deadLetter : undefined,
        resetForReplay: async (_organizationId: string, id: string) => ({ id, status: 'PENDING', attemptCount: 0 }),
      }),
    );

    expect(await service.replay('org-1', 'dlv-1')).toEqual({ id: 'dlv-1', status: 'PENDING', attemptCount: 0 });
    await expect(service.replay('org-2', 'dlv-1')).rejects.toThrow(/was not found/);
  });

  it('refuses to replay a test event: the sender sends a new one instead', async () => {
    const resetForReplay = vi.fn();
    const service = new WebhookDeliveryService(
      stub<WebhooksRepository>({
        findDeliveryForOrganization: async () => ({
          id: 'dlv-3',
          organizationId: 'org-1',
          status: 'DEAD_LETTER',
          eventType: 'webhook.test',
        }),
        resetForReplay,
      }),
    );
    await expect(service.replay('org-1', 'dlv-3')).rejects.toMatchObject({ status: 400 });
    expect(resetForReplay).not.toHaveBeenCalled();
  });

  it('refuses to replay a delivery that is not dead-lettered', async () => {
    const service = new WebhookDeliveryService(
      stub<WebhooksRepository>({
        findDeliveryForOrganization: async () => ({ id: 'dlv-2', organizationId: 'org-1', status: 'PENDING' }),
      }),
    );
    await expect(service.replay('org-1', 'dlv-2')).rejects.toThrow(
      /Only a DEAD_LETTER delivery can be replayed \(current status: PENDING\)/,
    );
  });
});
