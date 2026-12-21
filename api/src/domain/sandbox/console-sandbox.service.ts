import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  ConsoleSandboxEarnResult,
  ConsoleSandboxRedeemResult,
  ConsoleSandboxReset,
  CreditBalanceSnapshot,
  LoyaltyTransactionPage,
} from '@octap/contracts';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import { UUID_PATTERN } from '#infra/db/repositories/console-access.js';
import {
  ConsoleAccessError,
  ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';
import { SandboxRepository } from '#infra/db/repositories/sandbox.repository.js';
import { SandboxCreditsService } from './sandbox-credits.service.js';

type Input = Record<string, unknown>;

const EARN_KEYS = ['purchaseAmount', 'campaignId', 'preferAutoApply', 'idempotencyKey', 'credentialId'];
const REDEEM_KEYS = ['pointsAmount', 'discountAmount', 'currency', 'orderReference', 'idempotencyKey', 'credentialId'];

/**
 * The sandbox from the console (OCT-433): an Owner or a Business Developer, or the assistant on their
 * behalf, earns and redeems for a member on the sandbox ledger and starts it over. Earn and redeem run
 * `SandboxCreditsService` as one of the organization's active sandbox write keys, with the same
 * checks as the API-key routes, so a sandbox row always names the key it was made under. Nothing here
 * reaches a real balance, the chain or a webhook.
 *
 * The access check and the sandbox write are two transactions: the sandbox ledger opens its own, as
 * for an API key. A member removed in between only fails the write; nothing live is at stake.
 */
@Injectable()
export class ConsoleSandboxService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly sandbox: SandboxCreditsService,
    private readonly ledger: SandboxRepository,
  ) {}

  async earn(userId: string, orgId: string, memberId: string, input: Input): Promise<ConsoleSandboxEarnResult> {
    allowOnly(input, EARN_KEYS);
    const purchaseAmount = positiveInteger(input.purchaseAmount, 'purchaseAmount');
    if (input.campaignId !== undefined && input.campaignId !== null && !isUuid(input.campaignId))
      throw new BadRequestException('campaignId must be a UUID or null');
    if (input.preferAutoApply !== undefined && typeof input.preferAutoApply !== 'boolean')
      throw new BadRequestException('preferAutoApply must be true or false');
    const tenant = await this.sandboxKey(userId, orgId, input.credentialId);
    return this.sandbox.earn(tenant, {
      organizationEndUserId: memberId,
      purchaseAmount,
      idempotencyKey: idempotencyKey(input.idempotencyKey),
      ...(typeof input.campaignId === 'string' ? { campaignId: input.campaignId } : {}),
      ...(input.preferAutoApply === true ? { preferAutoApply: true } : {}),
    });
  }

  /** Reserves and settles at once: there is no customer device to sign in the sandbox. */
  async redeem(userId: string, orgId: string, memberId: string, input: Input): Promise<ConsoleSandboxRedeemResult> {
    allowOnly(input, REDEEM_KEYS);
    const pointsAmount = positiveInteger(input.pointsAmount, 'pointsAmount');
    if (typeof input.discountAmount !== 'number') throw new BadRequestException('discountAmount must be a number');
    if (typeof input.currency !== 'string') throw new BadRequestException('currency must be an ISO 4217 code');
    if (input.orderReference !== undefined && typeof input.orderReference !== 'string')
      throw new BadRequestException('orderReference must be text');
    const tenant = await this.sandboxKey(userId, orgId, input.credentialId);
    const hold = await this.sandbox.reserve(tenant, {
      organizationEndUserId: memberId,
      pointsAmount,
      discountAmount: input.discountAmount,
      currency: input.currency,
      orderReference: (input.orderReference as string | undefined) ?? `sandbox-${randomUUID().slice(0, 8)}`,
      idempotencyKey: idempotencyKey(input.idempotencyKey),
    });
    if (hold.status !== 'PENDING' || !hold.digest)
      throw new ConflictException(
        `This redemption is already ${hold.status}: retry with a new idempotencyKey to redeem again`,
      );
    return this.sandbox.finalize({ digest: hold.digest, signature: 'sandbox' });
  }

  /** Owner or Business Developer. Audited as `sandbox.reset`. */
  async reset(userId: string, orgId: string): Promise<ConsoleSandboxReset> {
    const cleared = await this.access(() =>
      this.organizations.withDeveloperAccess(userId, orgId, (tx) => this.ledger.reset(tx, orgId)),
    );
    return { isSandbox: true, ...cleared };
  }

  /**
   * The organization's sandbox history across members, for the console's Sandbox view of
   * Transactions. Anyone on the team who reads the live history reads this too.
   */
  async transactions(userId: string, orgId: string, query: Input): Promise<LoyaltyTransactionPage> {
    await this.reader(userId, orgId);
    return this.sandbox.listOrganizationTransactions(orgId, query);
  }

  /** One member's sandbox balance, beside their live one in the console's member panel. */
  async balance(userId: string, orgId: string, memberId: string): Promise<CreditBalanceSnapshot> {
    await this.reader(userId, orgId);
    return this.sandbox.balance(orgId, memberId);
  }

  /** Reading the sandbox takes what reading the live ledger takes: access to the organization. */
  private async reader(userId: string, orgId: string): Promise<void> {
    try {
      await this.organizations.withAccess(userId, orgId, false, async () => undefined);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      throw error;
    }
  }

  /**
   * The key the sandbox write is recorded under: the one named, or the newest active sandbox write
   * key. Also checks the caller is an Owner or a Business Developer of the organization.
   */
  private async sandboxKey(userId: string, orgId: string, credentialId: unknown): Promise<TenantContext> {
    if (credentialId !== undefined && !isUuid(credentialId))
      throw new BadRequestException('credentialId must be a UUID');
    const keys = await this.access(() => this.organizations.credentials(userId, orgId));
    const usable = keys
      .filter(
        (key) => key.status === 'ACTIVE' && key.environment === 'SANDBOX' && scopesOf(key.scopes).includes('write'),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const key = credentialId === undefined ? usable[0] : usable.find((item) => item.id === credentialId);
    if (!key)
      throw new ConflictException(
        credentialId === undefined
          ? 'There is no active sandbox write key. Create one in the console (API keys, environment SANDBOX, scope write) first'
          : 'credentialId is not an active sandbox write key of this organization',
      );
    return { organizationId: orgId, credentialId: key.id, scopes: scopesOf(key.scopes), environment: 'SANDBOX' };
  }

  private async access<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException(
          'Only an active Owner or Business Developer of an active organization can use its sandbox',
        );
      throw error;
    }
  }
}

function allowOnly(input: Input, keys: readonly string[]) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('Send a JSON object');
  const unknown = Object.keys(input).filter((key) => !keys.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported fields: ${unknown.join(', ')}`);
}

function positiveInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    throw new BadRequestException(`${name} must be a whole number greater than zero`);
  return value;
}

function idempotencyKey(value: unknown): string {
  if (value === undefined) return `console-sandbox-${randomUUID()}`;
  if (typeof value !== 'string' || !value.trim() || value.length > 255)
    throw new BadRequestException('idempotencyKey must be 1-255 characters');
  return value;
}

const scopesOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const isUuid = (value: unknown) => typeof value === 'string' && UUID_PATTERN.test(value);
