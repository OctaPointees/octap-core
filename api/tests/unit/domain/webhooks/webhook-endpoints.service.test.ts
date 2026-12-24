import { describe, expect, it, vi } from 'vitest';
import { WebhookEndpointsService } from '#domain/webhooks/webhook-endpoints.service.js';
import type { WebhooksRepository } from '#infra/db/repositories/webhooks.repository.js';
import { stub } from '../../../helpers/stub.js';

type Endpoint = {
  id: string;
  organizationId: string;
  url: string;
  secret: string;
  description?: string;
  status: string;
};

/** Minimal in-memory endpoint store with the repository's tenant-scoped lookup semantics. */
function inMemoryRepo() {
  const store = new Map<string, Endpoint>();
  let nextId = 1;
  return stub<WebhooksRepository>({
    createEndpoint: async (data: Omit<Endpoint, 'id' | 'status'>) => {
      const row = { id: `ep-${nextId++}`, status: 'ACTIVE', createdAt: new Date(), updatedAt: new Date(), ...data };
      store.set(row.id, row);
      return row;
    },
    listEndpoints: async (orgId: string) => [...store.values()].filter((e) => e.organizationId === orgId),
    findEndpointForOrganization: async (orgId: string, id: string) =>
      store.get(id)?.organizationId === orgId ? store.get(id) : undefined,
    setEndpointStatus: async (_organizationId: string, id: string, status: string) =>
      Object.assign(store.get(id)!, { status }),
    rotateEndpointSecret: async (_organizationId: string, id: string, secret: string) =>
      Object.assign(store.get(id)!, { secret }),
    changeEndpointUrl: async (orgId: string, id: string, url: string) =>
      store.get(id)?.organizationId === orgId ? Object.assign(store.get(id)!, { url }) : undefined,
    deleteEndpoint: async (orgId: string, id: string) =>
      store.get(id)?.organizationId === orgId ? store.delete(id) : false,
  });
}

describe('WebhookEndpointsService', () => {
  it('register returns the secret once, list never includes it', async () => {
    const service = new WebhookEndpointsService(inMemoryRepo());

    const registered = await service.register('org-1', 'https://merchant.example/hooks', 'POS integration');
    expect(registered.secret.startsWith('whsec_')).toBe(true);
    expect(registered.description).toBe('POS integration');

    const listed = await service.list('org-1');
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty('secret');
    expect(listed[0]).toMatchObject({ id: registered.id, url: 'https://merchant.example/hooks', status: 'ACTIVE' });
    expect(await service.list('org-2')).toEqual([]);
  });

  it.each(['', 'not-a-url', 'ftp://merchant.example'])('rejects an invalid URL (%j)', async (url) => {
    const service = new WebhookEndpointsService(
      stub<WebhooksRepository>({ createEndpoint: () => expect.fail('should not be called') }),
    );
    await expect(service.register('org-1', url)).rejects.toThrow(/valid http/);
  });

  it('disables, re-enables, and rotates the secret of an owned endpoint', async () => {
    const service = new WebhookEndpointsService(inMemoryRepo());
    const { id, secret } = await service.register('org-1', 'http://merchant.example/hooks');

    const disabled = await service.disable('org-1', id);
    expect(disabled.status).toBe('DISABLED');
    expect(disabled).not.toHaveProperty('secret');
    const enabled = await service.enable('org-1', id);
    expect(enabled.status).toBe('ACTIVE');
    expect(enabled).not.toHaveProperty('secret');

    const rotated = await service.rotateSecret('org-1', id);
    expect(rotated.secret).not.toBe(secret);
    expect(rotated.secret.startsWith('whsec_')).toBe(true);
  });

  it('changes the URL of an owned endpoint, checked like a new one, without showing the secret', async () => {
    const service = new WebhookEndpointsService(inMemoryRepo());
    const { id } = await service.register('org-1', 'https://merchant.example/hooks');

    const changed = await service.changeUrl('org-1', id, 'https://new.example/hooks');
    expect(changed).toMatchObject({ id, url: 'https://new.example/hooks' });
    expect(changed).not.toHaveProperty('secret');
    for (const url of ['', 'not-a-url', 'ftp://new.example', 'https://', 7])
      await expect(service.changeUrl('org-1', id, url)).rejects.toThrow(/valid http|url is required/);
    await expect(service.changeUrl('org-2', id, 'https://x.example')).rejects.toThrow(/was not found/);
  });

  it('deletes an owned endpoint once', async () => {
    const service = new WebhookEndpointsService(inMemoryRepo());
    const { id } = await service.register('org-1', 'https://merchant.example/hooks');

    await expect(service.remove('org-2', id)).rejects.toThrow(/was not found/);
    expect(await service.remove('org-1', id)).toEqual({ id, deleted: true });
    expect(await service.list('org-1')).toEqual([]);
    await expect(service.remove('org-1', id)).rejects.toThrow(/was not found/);
  });

  it('rejects managing another organization’s endpoint', async () => {
    const setEndpointStatus = vi.fn();
    const service = new WebhookEndpointsService(
      stub<WebhooksRepository>({
        findEndpointForOrganization: async () => undefined,
        setEndpointStatus,
        rotateEndpointSecret: setEndpointStatus,
      }),
    );

    await expect(service.disable('org-2', 'ep-1')).rejects.toThrow(/was not found/);
    await expect(service.enable('org-2', 'ep-1')).rejects.toThrow(/was not found/);
    await expect(service.rotateSecret('org-2', 'ep-1')).rejects.toThrow(/was not found/);
    expect(setEndpointStatus).not.toHaveBeenCalled();
  });
});
