import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MEMBERSHIP_BASE_MULTIPLIER_BPS,
  MEMBERSHIP_MAX_LEVEL_NAME_LENGTH,
  MEMBERSHIP_MAX_LEVELS,
  MEMBERSHIP_MAX_MULTIPLIER_BPS,
  MEMBERSHIP_MAX_REASON_LENGTH,
  type MembershipDowngrade,
  type MembershipHistoryPage,
  type MembershipMode,
  type MembershipPreviewDto,
  type MembershipProgressDto,
  type MembershipRule,
  type MembershipSettingsDto,
  type MembershipTemplateDto,
} from '@octap/contracts';
import { UUID_PATTERN } from '#infra/db/repositories/console-access.js';
import {
  ConsoleAccessError,
  ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';
import {
  MembershipRepository,
  MembershipRuleError,
  type MembershipSettingsValues,
} from '#infra/db/repositories/membership.repository.js';
import { isCounting } from '#infra/db/repositories/membership-rules.js';
import { IdentityService } from '../identity/identity.service.js';
import { MEMBERSHIP_TEMPLATES } from './templates.js';

const READ_DENIED = 'Only an active Owner or Business Developer of an active organization can view its levels';
const OWNER_DENIED = 'Only an active Owner of an active organization can change its levels';

async function run<T>(action: () => Promise<T>, denied = READ_DENIED): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ConsoleAccessError) throw new ForbiddenException(denied);
    if (error instanceof MembershipRuleError) {
      if (error.kind === 'NOT_FOUND') throw new NotFoundException(error.message);
      if (error.kind === 'CONFLICT') throw new ConflictException(error.message);
      throw new BadRequestException(error.message);
    }
    throw error;
  }
}

/** Membership levels for a merchant API key and for a signed-in customer (OCT-408). */
@Injectable()
export class MembershipService {
  constructor(
    private readonly membership: MembershipRepository,
    private readonly identity: IdentityService,
  ) {}

  /** While the feature is off its levels are hidden, though they are kept. */
  async settings(orgId: string): Promise<MembershipSettingsDto> {
    const settings = await this.membership.settings(orgId);
    return settings.mode === 'OFF' ? { ...settings, rule: null, downgrade: 'NEVER', levels: [] } : settings;
  }

  progress(orgId: string, memberId: string): Promise<MembershipProgressDto> {
    return run(() => this.membership.progress(orgId, memberId, undefined, { asEarned: true }));
  }

  setLevel(orgId: string, memberId: string, body: unknown): Promise<MembershipProgressDto> {
    const values = parseSetLevel(body);
    return run(() => this.membership.setLevel({ organizationId: orgId, memberId, by: 'SERVER', ...values }));
  }

  /** The customer is whoever the token names, so no one can read another's level. */
  async mine(body: unknown): Promise<MembershipProgressDto> {
    const input = objectOf(body, ['organizationId', 'idToken']);
    if (typeof input.organizationId !== 'string' || !UUID_PATTERN.test(input.organizationId))
      throw new BadRequestException('organizationId must be an organization id');
    if (typeof input.idToken !== 'string' || !input.idToken) throw new BadRequestException('idToken is required');
    const customer = await this.identity.verifyCustomer(input.idToken, input.organizationId);
    if (!customer.memberId || !customer.active)
      throw new ForbiddenException('This customer is not an active member of the organization');
    const { organizationId } = input as { organizationId: string };
    return run(() => this.membership.progress(organizationId, customer.memberId!, undefined, { asEarned: true }));
  }
}

/** Membership levels from the console: the Owner changes them, a Business Developer may look. */
@Injectable()
export class ConsoleMembershipService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly membership: MembershipRepository,
  ) {}

  settings(userId: string, orgId: string): Promise<MembershipSettingsDto> {
    return run(() => this.organizations.withAccess(userId, orgId, false, (tx) => this.membership.settings(orgId, tx)));
  }

  templates(userId: string, orgId: string): Promise<MembershipTemplateDto[]> {
    return run(() => this.organizations.withAccess(userId, orgId, false, async () => MEMBERSHIP_TEMPLATES));
  }

  update(userId: string, orgId: string, body: unknown): Promise<MembershipSettingsDto> {
    const values = parseSettings(body);
    return run(
      () =>
        this.organizations.withOwnerAccess(userId, orgId, (tx) => this.membership.updateSettings(orgId, values, tx)),
      OWNER_DENIED,
    );
  }

  preview(userId: string, orgId: string, body: unknown): Promise<MembershipPreviewDto> {
    const values = parseSettings(body);
    return run(
      () => this.organizations.withOwnerAccess(userId, orgId, (tx) => this.membership.preview(orgId, values, tx)),
      OWNER_DENIED,
    );
  }

  progress(userId: string, orgId: string, memberId: string): Promise<MembershipProgressDto> {
    return run(() =>
      this.organizations.withAccess(userId, orgId, false, (tx) => this.membership.progress(orgId, memberId, tx)),
    );
  }

  history(
    userId: string,
    orgId: string,
    memberId: string,
    query: Record<string, unknown>,
  ): Promise<MembershipHistoryPage> {
    objectOf(query, ['limit', 'cursor']);
    const limit = query.limit === undefined ? 25 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('limit must be 1–100');
    const { cursor } = query;
    if (cursor !== undefined && (typeof cursor !== 'string' || !UUID_PATTERN.test(cursor)))
      throw new BadRequestException('Invalid cursor');
    return run(async () => {
      const page = await this.organizations.withAccess(userId, orgId, false, (tx) =>
        this.membership.history(orgId, memberId, limit, cursor as string | undefined, tx),
      );
      if (!page) throw new BadRequestException('Invalid cursor');
      return page;
    });
  }

  setLevel(userId: string, orgId: string, memberId: string, body: unknown): Promise<MembershipProgressDto> {
    return run(
      () =>
        this.organizations.withOwnerAccess(userId, orgId, (tx) =>
          this.membership.setLevel(
            // The Owner overrides one customer's level: the history must say why. Checked once access
            // is, so a Business Developer hears 403, not what the body lacks.
            { organizationId: orgId, memberId, by: 'OWNER', ...parseSetLevel(body, true) },
            tx,
          ),
        ),
      OWNER_DENIED,
    );
  }

  removeManual(userId: string, orgId: string, memberId: string): Promise<MembershipProgressDto> {
    return run(
      () =>
        this.organizations.withOwnerAccess(userId, orgId, (tx) => this.membership.removeManual(orgId, memberId, tx)),
      OWNER_DENIED,
    );
  }
}

function objectOf(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new BadRequestException('The request must be an object');
  const unknown = Object.keys(value).filter((key) => !fields.includes(key));
  if (unknown.length > 0) throw new BadRequestException(`Unsupported fields: ${unknown.join(', ')}`);
  return value as Record<string, unknown>;
}

function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw new BadRequestException(`${field} must be one of ${allowed.join(', ')}`);
  return value as T;
}

function idOf(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new BadRequestException(`${field} must be an id`);
  return value.toLowerCase();
}

const MODES: readonly MembershipMode[] = ['OFF', 'OCTAP', 'OWN_CODE'];
const RULES: readonly MembershipRule[] = ['POINTS_EARNED', 'MONEY_SPENT', 'PURCHASE_COUNT', 'MANUAL'];
const DOWNGRADES: readonly MembershipDowngrade[] = ['NEVER', 'YEARLY'];

/** A `MembershipSettingsInput`, checked field by field; any problem is a 400. */
export function parseSettings(body: unknown): MembershipSettingsValues {
  const input = objectOf(body, ['mode', 'rule', 'downgrade', 'levels', 'removed']);
  const mode = oneOf(input.mode, 'mode', MODES);
  const rule = input.rule === null ? null : oneOf(input.rule, 'rule', RULES);
  const downgrade = oneOf(input.downgrade, 'downgrade', DOWNGRADES);
  if (!Array.isArray(input.levels) || input.levels.length > MEMBERSHIP_MAX_LEVELS)
    throw new BadRequestException(`levels must be a list of at most ${MEMBERSHIP_MAX_LEVELS}`);
  const levels = input.levels.map((item) => {
    const level = objectOf(item, ['id', 'name', 'target', 'multiplierBps']);
    const name = typeof level.name === 'string' ? level.name.trim() : '';
    if (!name || name.length > MEMBERSHIP_MAX_LEVEL_NAME_LENGTH)
      throw new BadRequestException(
        `A level's name must be nonempty and at most ${MEMBERSHIP_MAX_LEVEL_NAME_LENGTH} characters`,
      );
    const target = level.target ?? null;
    if (target !== null && (!Number.isSafeInteger(target) || (target as number) < 0))
      throw new BadRequestException(`The target of ${name} must be a whole number, 0 or more`);
    const multiplierBps = level.multiplierBps ?? MEMBERSHIP_BASE_MULTIPLIER_BPS;
    if (
      !Number.isInteger(multiplierBps) ||
      (multiplierBps as number) < MEMBERSHIP_BASE_MULTIPLIER_BPS ||
      (multiplierBps as number) > MEMBERSHIP_MAX_MULTIPLIER_BPS
    )
      throw new BadRequestException(
        `The extra points of ${name} must be ${MEMBERSHIP_BASE_MULTIPLIER_BPS}–${MEMBERSHIP_MAX_MULTIPLIER_BPS} (1x–10x)`,
      );
    return {
      ...(level.id === undefined ? {} : { id: idOf(level.id, 'A level id') }),
      name,
      target: target as number | null,
      multiplierBps: multiplierBps as number,
    };
  });
  if (new Set(levels.map((level) => level.name.toLowerCase())).size !== levels.length)
    throw new BadRequestException('Two levels cannot have the same name');
  if (isCounting(rule)) {
    for (const [i, level] of levels.entries()) {
      if (level.target === null) throw new BadRequestException(`${level.name} needs a target`);
      if (i > 0 && level.target <= levels[i - 1].target!)
        throw new BadRequestException(`The target of ${level.name} must be above the one of ${levels[i - 1].name}`);
    }
  } else if (levels.some((level) => level.target !== null)) {
    throw new BadRequestException('A level has a target only with a rule that counts something');
  }
  if (mode === 'OCTAP' && rule === null) throw new BadRequestException('Pick a rule before turning levels on');
  if (mode === 'OCTAP' && levels.length === 0)
    throw new BadRequestException('Add at least one level before turning levels on');
  const removedInput = input.removed ?? [];
  if (!Array.isArray(removedInput)) throw new BadRequestException('removed must be a list');
  const removed = removedInput.map((item) => {
    const entry = objectOf(item, ['levelId', 'moveToLevelId']);
    return {
      levelId: idOf(entry.levelId, 'levelId'),
      ...(entry.moveToLevelId === undefined
        ? {}
        : { moveToLevelId: entry.moveToLevelId === null ? null : idOf(entry.moveToLevelId, 'moveToLevelId') }),
    };
  });
  return { mode, rule, downgrade, levels, removed };
}

function parseSetLevel(body: unknown, reasonRequired = false): { levelId: string | null; reason?: string } {
  const input = objectOf(body, ['levelId', 'reason']);
  if (input.levelId === undefined) throw new BadRequestException('levelId is required; null for no level');
  const levelId = input.levelId === null ? null : idOf(input.levelId, 'levelId');
  if (
    input.reason !== undefined &&
    (typeof input.reason !== 'string' || input.reason.length > MEMBERSHIP_MAX_REASON_LENGTH)
  )
    throw new BadRequestException(`reason must be a string of at most ${MEMBERSHIP_MAX_REASON_LENGTH} characters`);
  const reason = typeof input.reason === 'string' ? input.reason.trim() || undefined : undefined;
  if (reasonRequired && !reason)
    throw new BadRequestException('reason is required: say why you set this level by hand');
  return { levelId, ...(reason ? { reason } : {}) };
}
