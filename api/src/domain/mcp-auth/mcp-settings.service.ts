import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  MCP_PERSON_ACCESS,
  type McpPeopleList,
  type McpPersonAccess,
  type McpPersonAccessUpdated,
  type McpSettings,
  type McpSettingsUpdated,
} from '@octap/contracts';
import {
  ConsoleAccessError,
  ConsoleNotFoundError,
  ConsoleValidationError,
} from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { McpOAuthService } from './mcp-oauth.service.js';

const KEYS = ['enabled', 'writesEnabled'];

/**
 * Whether MCP hosts may use an organization, and make changes in it, and each person's own access
 * on top (OCT-437). The settings are read on every MCP sign-in and every use of an MCP token
 * (`McpOAuthService`), so a change applies at once; turning MCP off, or blocking a person, also
 * signs out their connections.
 */
@Injectable()
export class McpSettingsService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly oauth: McpOAuthService,
  ) {}

  /** Owner or Business Developer: the dashboard shows a Developer why MCP doesn't work. */
  async get(userId: string, organizationId: string): Promise<McpSettings> {
    const { person, ...settings } = await this.run(
      () => this.organizations.mcpSettings(userId, organizationId),
      'read',
    );
    return { ...settings, yourAccess: person };
  }

  /** Owner only. Turning MCP off signs out every connection to the organization. */
  async update(userId: string, organizationId: string, input: Record<string, unknown>): Promise<McpSettingsUpdated> {
    const keys = Object.keys(input ?? {});
    if (!input || keys.length === 0 || keys.some((key) => !KEYS.includes(key)))
      throw new BadRequestException(`Send one or both of ${KEYS.join(', ')}`);
    for (const key of keys)
      if (typeof input[key] !== 'boolean') throw new BadRequestException(`Send ${key} as true or false`);
    const settings = await this.run(
      () =>
        this.organizations.setMcpSettings(userId, organizationId, {
          enabled: input.enabled as boolean | undefined,
          writesEnabled: input.writesEnabled as boolean | undefined,
        }),
      'change',
    );
    const signedOut = settings.enabled ? 0 : await this.oauth.signOutOrganization(organizationId);
    // An Owner's own access is never set (`setPersonAccess` refuses it), so it is always ALLOWED.
    return { ...settings, yourAccess: 'ALLOWED', signedOut };
  }

  /** Owner only: everyone who could use MCP here, with their own access and open connections. */
  async people(ownerId: string, organizationId: string): Promise<McpPeopleList> {
    const rows = await this.run(() => this.organizations.mcpPeople(ownerId, organizationId), 'people');
    const counts = await this.oauth.connectionCounts(organizationId);
    return {
      items: rows.map((row) => ({
        user: { id: row.userId, label: row.label },
        persona: row.role === 'OWNER' ? 'BUSINESS_OWNER' : 'BUSINESS_DEVELOPER',
        access: row.access,
        connections: counts.get(row.userId) ?? 0,
      })),
    };
  }

  /** Owner only, for someone else. Blocking signs out the person's connections to the organization. */
  async setPersonAccess(
    ownerId: string,
    organizationId: string,
    userId: string,
    input: Record<string, unknown>,
  ): Promise<McpPersonAccessUpdated> {
    const keys = Object.keys(input ?? {});
    const access = input?.access;
    if (keys.length !== 1 || !MCP_PERSON_ACCESS.includes(access as McpPersonAccess))
      throw new BadRequestException(`Send access as one of ${MCP_PERSON_ACCESS.join(', ')}`);
    const { to } = await this.run(
      () => this.organizations.setMcpPersonAccess(ownerId, organizationId, userId, access as McpPersonAccess),
      'people',
    );
    const signedOut = to === 'BLOCKED' ? await this.oauth.signOutPerson(organizationId, userId) : 0;
    return { access: to, signedOut };
  }

  private async run<T>(action: () => Promise<T>, verb: 'read' | 'change' | 'people'): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException(
          verb === 'read'
            ? 'Only an active Owner or Business Developer of an active organization can read its MCP settings'
            : verb === 'change'
              ? 'Only the active Owner of an active organization can change its MCP settings'
              : "Only the active Owner of an active organization can manage its people's MCP access",
        );
      if (error instanceof ConsoleValidationError) throw new BadRequestException(error.message);
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException(error.message);
      throw error;
    }
  }
}
