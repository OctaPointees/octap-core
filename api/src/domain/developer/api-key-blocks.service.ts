import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  API_KEY_BLOCK_REASONS,
  API_KEY_BLOCK_REASONS_SHOWN,
  type ApiKeyBlockReason,
  type PlatformApiCredential,
} from '@octap/contracts';
import { OutboundEmailsService, emailQueueConfigured } from '#domain/mail/outbound-emails.service.js';
import { readNote, readReason } from '#domain/reasons/reason-input.js';
import { recordAudit, recordPlatformAudit, recordPlatformRead } from '#infra/db/repositories/audit.repository.js';
import { ApiCredentialsRepository, type ApiCredential } from '#infra/db/repositories/api-credentials.repository.js';
import { ConsoleAccessError, ConsoleNotFoundError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { queueEmail } from '#infra/db/repositories/outbound-emails.repository.js';
import { supportEmail } from '#infra/db/repositories/organization-suspensions.repository.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';

const shown = (reasonCode: string | null) =>
  (API_KEY_BLOCK_REASONS_SHOWN as readonly string[]).includes(reasonCode ?? '');

/**
 * A System Admin blocks or unblocks one API key (role gaps, 2026-12-21), when a key leaks or is
 * misused and the organization can't be reached in time. A blocked key is refused by the API key
 * guard (403 `API_KEY_BLOCKED`); the organization can still revoke it, never unblock it.
 *
 * Each change is recorded twice, in its transaction: in the platform audit log with the whole
 * reason and note, and in the organization's audit log with the reason only when the organization
 * can act on it (`API_KEY_BLOCK_REASONS_SHOWN`). Its Owners are emailed the same way.
 */
@Injectable()
export class ApiKeyBlocksService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly credentials: ApiCredentialsRepository,
    private readonly outbound: OutboundEmailsService,
  ) {}

  /** The organization's active keys with their block, the read recorded in its audit log. */
  list(userId: string, organizationId: string): Promise<PlatformApiCredential[]> {
    return this.run(() =>
      this.organizations.withPlatformAdmin(userId, organizationId, async (tx) => {
        const db = tx as unknown as DrizzleDb;
        const rows = await this.credentials.platformList(db, organizationId);
        await recordPlatformRead(db, organizationId, 'platform.api_keys.read', {});
        return rows.map(toPlatformCredential);
      }),
    );
  }

  block(userId: string, organizationId: string, credentialId: string, input: unknown): Promise<PlatformApiCredential> {
    const reason = readReason(input, API_KEY_BLOCK_REASONS);
    return this.change(userId, organizationId, credentialId, reason, null);
  }

  unblock(
    userId: string,
    organizationId: string,
    credentialId: string,
    input: unknown,
  ): Promise<PlatformApiCredential> {
    const body = (input ?? {}) as Record<string, unknown>;
    if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'note'))
      throw new BadRequestException('Only a note may be sent');
    return this.change(userId, organizationId, credentialId, null, readNote(body.note));
  }

  private change(
    userId: string,
    organizationId: string,
    credentialId: string,
    block: { reasonCode: ApiKeyBlockReason; note: string | null } | null,
    unblockNote: string | null,
  ): Promise<PlatformApiCredential> {
    return this.run(() =>
      this.organizations.withPlatformAdmin(userId, organizationId, async (tx) => {
        const db = tx as unknown as DrizzleDb;
        const result = await this.credentials.setBlock(db, organizationId, credentialId, block);
        if (!result) throw new ConsoleNotFoundError('API key not found in this organization');
        if (result.before.status !== 'ACTIVE')
          throw new ConflictException('Only an active API key can be blocked or unblocked');
        // Blocking again for the same reason is a retry; for another, the new reason would not be kept.
        if (!result.changed && block && result.before.blockReasonCode !== block.reasonCode)
          throw new ConflictException('This key is already blocked for another reason: unblock it first');
        if (!result.changed) return toPlatformCredential(result.after);
        const action = block ? 'api_key.blocked' : 'api_key.unblocked';
        const reasonCode = block?.reasonCode ?? result.before.blockReasonCode;
        await recordAudit(db, {
          organizationId,
          action,
          targetType: 'api_key',
          targetId: credentialId,
          changes: { reasonCode: shown(reasonCode) ? reasonCode : null },
        });
        await recordPlatformAudit(db, {
          action,
          targetType: 'api_key',
          targetId: credentialId,
          changes: { organizationId, reasonCode, note: block ? block.note : unblockNote },
        });
        await this.emailOwners(
          tx,
          organizationId,
          result.after,
          block ? (shown(reasonCode) ? 'SHOWN' : 'INTERNAL') : 'UNBLOCKED',
        );
        return toPlatformCredential(result.after);
      }),
    );
  }

  /** One email to each active Owner, queued in the change's transaction. Nothing when email isn't set up. */
  private async emailOwners(
    tx: Parameters<typeof queueEmail>[0],
    organizationId: string,
    key: ApiCredential,
    kind: 'SHOWN' | 'INTERNAL' | 'UNBLOCKED',
  ): Promise<void> {
    if (!emailQueueConfigured()) return;
    const contacts = await this.credentials.ownerContacts(tx as unknown as DrizzleDb, organizationId);
    if (!contacts) return;
    const email = apiKeyBlockEmail({ organizationName: contacts.name, key, kind, contactEmail: supportEmail() });
    for (const to of contacts.emails)
      await queueEmail(tx, this.outbound.compose({ to, ...email }, { organizationId, invitationId: null }));
  }

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin access is required');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException(error.message || 'Organization not found');
      throw error;
    }
  }
}

/**
 * What the Owners read when OctaP blocks or unblocks one of their keys. A reason they can act on (a
 * leak) says so and what to do; any other reads as one plain sentence. English, then Vietnamese.
 */
export function apiKeyBlockEmail(context: {
  organizationName: string;
  key: Pick<ApiCredential, 'name' | 'keyPrefix'>;
  kind: 'SHOWN' | 'INTERNAL' | 'UNBLOCKED';
  contactEmail: string | null;
}): { subject: string; text: string } {
  const { organizationName: org, kind } = context;
  const key = `"${context.key.name}" (${context.key.keyPrefix}…)`;
  const contact = context.contactEmail ? ` (${context.contactEmail})` : '';
  const [subject, en, vi] =
    kind === 'UNBLOCKED'
      ? [
          `${org}: OctaP unblocked an API key`,
          [`OctaP unblocked the API key ${key} of ${org}. It works again.`],
          [`OctaP đã mở khoá API key ${key} của ${org}. Key hoạt động lại bình thường.`],
        ]
      : kind === 'SHOWN'
        ? [
            `${org}: OctaP blocked an API key`,
            [
              `OctaP blocked the API key ${key} of ${org}: it may have leaked. Every call with it is refused now.`,
              'Create a new key in the console, switch your system to it, then revoke this one.',
            ],
            [
              `OctaP đã khoá API key ${key} của ${org} vì key có thể đã bị lộ. Mọi lệnh gọi bằng key này đều bị từ chối.`,
              'Hãy tạo key mới trong console, chuyển hệ thống sang key mới rồi thu hồi key này.',
            ],
          ]
        : [
            `${org}: OctaP blocked an API key`,
            [
              `OctaP blocked the API key ${key} of ${org}. Every call with it is refused now. Contact OctaP if you need help${contact}.`,
            ],
            [
              `Một API key của bạn đã bị OctaP khoá: ${key}. Mọi lệnh gọi bằng key này đều bị từ chối. Liên hệ OctaP nếu cần hỗ trợ${contact}.`,
            ],
          ];
  return { subject, text: [...en, '', '—', '', ...vi, '', 'OctaP'].join('\n') };
}

function toPlatformCredential(row: ApiCredential): PlatformApiCredential {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    status: row.status,
    environment: row.environment,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    blocked: row.blockedAt
      ? { at: row.blockedAt.toISOString(), reasonCode: row.blockReasonCode as ApiKeyBlockReason, note: row.blockNote }
      : null,
  };
}
