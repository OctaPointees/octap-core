import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { API_KEY_BLOCK_REASONS_SHOWN } from '@octap/contracts';
import type { ApiKeyBlockReason, ConsoleCredential, CreatedConsoleCredential } from '@octap/contracts';
import { ApiCredentialsService } from '#infra/auth/api-credentials.service.js';
import type { ApiCredential } from '#infra/db/repositories/api-credentials.repository.js';
import { requireLicenseFeature } from '#infra/db/repositories/license-enforcement.js';
import {
  ConsoleAccessError,
  ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';

type DeveloperRole = 'OWNER' | 'BUSINESS_DEVELOPER';

/**
 * An organization's API keys, managed from the console by its Owner or a Business Developer.
 * A key's scopes are what it can do, whoever holds it: only the Owner creates or manages a key with
 * more than `read`. There is no `admin` scope: managing webhooks and the refund policy is console-only.
 */
@Injectable()
export class ConsoleApiCredentialsService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly apiCredentials: ApiCredentialsService,
  ) {}

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('You do not have permission for this organization or operation');
      throw error;
    }
  }

  list(userId: string, orgId: string): Promise<ConsoleCredential[]> {
    return this.run(async () => (await this.organizations.credentials(userId, orgId)).map(toConsoleCredential));
  }

  /**
   * `read` is the default; only the Owner may ask for a live `write` key. A sandbox key needs the
   * license's sandbox (402 without it): it would be refused on every call anyway.
   */
  issue(userId: string, orgId: string, input: Record<string, unknown>): Promise<CreatedConsoleCredential> {
    if (
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).some((key) => !['name', 'scope', 'environment'].includes(key))
    )
      throw new BadRequestException('Only name, scope and environment can be set on an API key');
    const name = credentialName(input.name);
    if (input.scope !== undefined && input.scope !== 'read' && input.scope !== 'write')
      throw new BadRequestException('scope must be read or write');
    if (input.environment !== undefined && input.environment !== 'LIVE' && input.environment !== 'SANDBOX')
      throw new BadRequestException('environment must be LIVE or SANDBOX');
    const environment = input.environment ?? 'LIVE';
    const scopes = input.scope === 'write' ? ['read', 'write'] : ['read'];
    return this.run(async () => {
      const { credential, rawKey } = await this.organizations.withDeveloperAccess(userId, orgId, async (tx, role) => {
        if (role !== 'OWNER' && environment === 'LIVE' && scopes.includes('write'))
          throw new ForbiddenException(
            'Only the Owner can create a live write key; a Business Developer creates read keys and sandbox keys',
          );
        if (environment === 'SANDBOX') await requireLicenseFeature(tx, orgId, 'sandbox');
        return this.apiCredentials.issue(orgId, name, scopes, tx, environment);
      });
      return { ...toConsoleCredential(credential), rawKey };
    });
  }

  rename(
    userId: string,
    orgId: string,
    credentialId: string,
    input: Record<string, unknown>,
  ): Promise<ConsoleCredential> {
    if (!input || typeof input !== 'object' || Object.keys(input).some((key) => key !== 'name'))
      throw new BadRequestException('Only the name of an API key can be changed');
    const name = credentialName(input.name);
    return this.run(async () =>
      toConsoleCredential(
        await this.organizations.withDeveloperAccess(userId, orgId, (tx, role) =>
          this.apiCredentials.rename(orgId, credentialId, name, { tx, authorize: keyAuthority(role) }),
        ),
      ),
    );
  }

  /** The row stays, as REVOKED; the key fails authentication from the next request on. */
  revoke(userId: string, orgId: string, credentialId: string) {
    return this.run(async () => {
      await this.organizations.withDeveloperAccess(userId, orgId, (tx, role) =>
        this.apiCredentials.revoke(orgId, credentialId, { tx, authorize: keyAuthority(role) }),
      );
      return { revoked: true as const };
    });
  }
}

/**
 * The Owner manages every key; a Business Developer read-only ones and sandbox ones, never a live
 * write key: a sandbox key cannot change anything real (OCT-297).
 */
function keyAuthority(role: DeveloperRole) {
  return (credential: Pick<ApiCredential, 'scopes' | 'environment'>) => {
    if (role === 'OWNER' || credential.environment === 'SANDBOX') return;
    if ((credential.scopes as string[]).some((scope) => scope !== 'read'))
      throw new ForbiddenException('Only the Owner can revoke or rename a key with more than read access');
  };
}

function credentialName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100)
    throw new BadRequestException('name must be 1–100 characters');
  return value.trim();
}

/** Whitelists the fields the console may see: never the key hash. */
function toConsoleCredential(
  row: Pick<
    ApiCredential,
    | 'id'
    | 'name'
    | 'keyPrefix'
    | 'scopes'
    | 'status'
    | 'environment'
    | 'createdAt'
    | 'lastUsedAt'
    | 'blockedAt'
    | 'blockReasonCode'
  >,
): ConsoleCredential {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    scopes: row.scopes as string[],
    status: row.status,
    environment: row.environment,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    // The reason only when the organization can act on it (`API_KEY_BLOCK_REASONS_SHOWN`).
    blocked: row.blockedAt
      ? {
          at: row.blockedAt.toISOString(),
          reasonCode: (API_KEY_BLOCK_REASONS_SHOWN as readonly string[]).includes(row.blockReasonCode ?? '')
            ? (row.blockReasonCode as ApiKeyBlockReason)
            : null,
        }
      : null,
  };
}
