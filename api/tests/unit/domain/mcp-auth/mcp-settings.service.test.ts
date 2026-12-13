import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { McpSettingsService } from '#domain/mcp-auth/mcp-settings.service.js';
import {
  ConsoleAccessError,
  ConsoleNotFoundError,
  ConsoleValidationError,
} from '#infra/db/repositories/console-access.js';

const USER = '6f1c2a5e-8f3b-4d2a-9c1e-2b7d4e5f6a7b';
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function setup(saved = { enabled: true, writesEnabled: true }) {
  const organizations = {
    mcpSettings: vi.fn(async () => ({ enabled: true, writesEnabled: false, person: 'READ_ONLY' as const })),
    setMcpSettings: vi.fn(async () => saved),
    mcpPeople: vi.fn(async () => [
      { userId: USER, label: 'Owner', role: 'OWNER' as const, access: 'ALLOWED' as const },
      { userId: OTHER, label: 'Lan', role: 'BUSINESS_DEVELOPER' as const, access: 'BLOCKED' as const },
    ]),
    setMcpPersonAccess: vi.fn(async (_o: string, _org: string, _u: string, to: string) => ({ from: 'ALLOWED', to })),
  };
  const oauth = {
    signOutOrganization: vi.fn(async () => 3),
    signOutPerson: vi.fn(async () => 2),
    connectionCounts: vi.fn(async () => new Map([[USER, 1]])),
  };
  return { service: new McpSettingsService(organizations as never, oauth as never), organizations, oauth };
}

describe('McpSettingsService', () => {
  it('reads the settings for a member', async () => {
    const { service, organizations } = setup();
    await expect(service.get(USER, ORG)).resolves.toEqual({
      enabled: true,
      writesEnabled: false,
      yourAccess: 'READ_ONLY',
    });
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
      yourAccess: 'ALLOWED',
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

  it('lists the people who could use MCP, with their access and open connections', async () => {
    const { service } = setup();
    await expect(service.people(USER, ORG)).resolves.toEqual({
      items: [
        { user: { id: USER, label: 'Owner' }, persona: 'BUSINESS_OWNER', access: 'ALLOWED', connections: 1 },
        { user: { id: OTHER, label: 'Lan' }, persona: 'BUSINESS_DEVELOPER', access: 'BLOCKED', connections: 0 },
      ],
    });
  });

  it('signs a person out when they are blocked, and only then', async () => {
    const { service, organizations, oauth } = setup();
    await expect(service.setPersonAccess(USER, ORG, OTHER, { access: 'BLOCKED' })).resolves.toEqual({
      access: 'BLOCKED',
      signedOut: 2,
    });
    expect(organizations.setMcpPersonAccess).toHaveBeenCalledWith(USER, ORG, OTHER, 'BLOCKED');
    expect(oauth.signOutPerson).toHaveBeenCalledWith(ORG, OTHER);
    await expect(service.setPersonAccess(USER, ORG, OTHER, { access: 'READ_ONLY' })).resolves.toEqual({
      access: 'READ_ONLY',
      signedOut: 0,
    });
    expect(oauth.signOutPerson).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['nothing', null],
    ['an unknown access', { access: 'SOMETIMES' }],
    ['another key', { access: 'BLOCKED', reason: 'x' }],
  ])("refuses %s for a person's access with 400", async (_name, body) => {
    const { service, organizations } = setup();
    await expect(service.setPersonAccess(USER, ORG, OTHER, body as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(organizations.setMcpPersonAccess).not.toHaveBeenCalled();
  });

  it("turns the repository's refusals into 403, 400 and 404", async () => {
    const { service, organizations } = setup();
    organizations.mcpPeople.mockRejectedValueOnce(new ConsoleAccessError());
    await expect(service.people(USER, ORG)).rejects.toThrow("can manage its people's MCP access");
    organizations.setMcpPersonAccess.mockRejectedValueOnce(new ConsoleValidationError('You cannot change your own'));
    await expect(service.setPersonAccess(USER, ORG, USER, { access: 'BLOCKED' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    organizations.setMcpPersonAccess.mockRejectedValueOnce(new ConsoleNotFoundError('No such person'));
    await expect(service.setPersonAccess(USER, ORG, OTHER, { access: 'BLOCKED' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('passes any other error on', async () => {
    const { service, organizations } = setup();
    const boom = new Error('database down');
    organizations.mcpSettings.mockRejectedValueOnce(boom);
    await expect(service.get(USER, ORG)).rejects.toBe(boom);
  });
});
