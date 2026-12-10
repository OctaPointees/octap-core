import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { McpSettings, McpSettingsUpdated } from '@octap/contracts';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { McpOAuthService } from './mcp-oauth.service.js';

const KEYS = ['enabled', 'writesEnabled'];

/**
 * Whether MCP hosts may use an organization, and make changes in it (OCT-437). The settings are read
 * on every MCP sign-in and every use of an MCP token (`McpOAuthService`), so a change applies at once;
 * turning MCP off also signs out every connection to the organization.
 */
@Injectable()
export class McpSettingsService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly oauth: McpOAuthService,
  ) {}

  /** Owner or Business Developer: the dashboard shows a Developer why MCP doesn't work. */
  get(userId: string, organizationId: string): Promise<McpSettings> {
    return this.run(() => this.organizations.mcpSettings(userId, organizationId), 'read');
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
    return { ...settings, signedOut };
  }

  private async run<T>(action: () => Promise<T>, verb: 'read' | 'change'): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException(
          verb === 'read'
            ? 'Only an active Owner or Business Developer of an active organization can read its MCP settings'
            : 'Only the active Owner of an active organization can change its MCP settings',
        );
      throw error;
    }
  }
}
