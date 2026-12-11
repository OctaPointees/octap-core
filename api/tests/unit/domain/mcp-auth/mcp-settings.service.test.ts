import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { McpSettingsService } from '#domain/mcp-auth/mcp-settings.service.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';

const USER = '6f1c2a5e-8f3b-4d2a-9c1e-2b7d4e5f6a7b';
const ORG = '11111111-1111-4111-8111-111111111111';

function setup(saved = { enabled: true, writesEnabled: true }) {
  const organizations = {
    mcpSettings: vi.fn(async () => ({ enabled: true, writesEnabled: false })),
    setMcpSettings: vi.fn(async () => saved),
  };
  const oauth = { signOutOrganization: vi.fn(async () => 3) };
  return { service: new McpSettingsService(organizations as never, oauth as never), organizations, oauth };
}

describe('McpSettingsService', () => {
  it('reads the settings for a member', async () => {
    const { service, organizations } = setup();
    await expect(service.get(USER, ORG)).resolves.toEqual({ enabled: true, writesEnabled: false });
    expect(organizations.mcpSettings).toHaveBeenCalledWith(USER, ORG);
  });

  it.each([
    ['nothing', null],
    ['an empty body', {}],
    ['an unknown key', { enabled: true, other: 1 }],
    ['a value that is not a boolean', { writesEnabled: 'no' }],
  ])('refuses %s with 400', async (_name, body) => {
    const { service, organizations } = setup();
    await expect(service.update(USER, ORG, body as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(organizations.setMcpSettings).not.toHaveBeenCalled();
  });

  it('signs nobody out while MCP stays on', async () => {
    const { service, organizations, oauth } = setup({ enabled: true, writesEnabled: false });
    await expect(service.update(USER, ORG, { writesEnabled: false })).resolves.toEqual({
      enabled: true,
      writesEnabled: false,
      signedOut: 0,
    });
    expect(organizations.setMcpSettings).toHaveBeenCalledWith(USER, ORG, { enabled: undefined, writesEnabled: false });
    expect(oauth.signOutOrganization).not.toHaveBeenCalled();
  });

  it('signs every connection out when MCP is turned off', async () => {
    const { service, oauth } = setup({ enabled: false, writesEnabled: true });
    await expect(service.update(USER, ORG, { enabled: false })).resolves.toMatchObject({ signedOut: 3 });
    expect(oauth.signOutOrganization).toHaveBeenCalledWith(ORG);
  });

  it('turns a missing membership into 403, with what each action needs', async () => {
    const { service, organizations } = setup();
    organizations.mcpSettings.mockRejectedValueOnce(new ConsoleAccessError());
    organizations.setMcpSettings.mockRejectedValueOnce(new ConsoleAccessError());
    await expect(service.get(USER, ORG)).rejects.toThrow(
      new ForbiddenException(
        'Only an active Owner or Business Developer of an active organization can read its MCP settings',
      ),
    );
    await expect(service.update(USER, ORG, { enabled: true })).rejects.toThrow(
      new ForbiddenException('Only the active Owner of an active organization can change its MCP settings'),
    );
  });

  it('passes any other error on', async () => {
    const { service, organizations } = setup();
    const boom = new Error('database down');
    organizations.mcpSettings.mockRejectedValueOnce(boom);
    await expect(service.get(USER, ORG)).rejects.toBe(boom);
  });
});
