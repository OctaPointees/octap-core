import { createHash } from 'node:crypto';
import { BadRequestException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import {
  EMAIL_CODE_WINDOW_MS,
  type ConsoleIdentity,
  type EmailCodeSent,
  type EmailCodeVerified,
} from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { AuditRepository } from '#infra/db/repositories/audit.repository.js';
import { normalizeDestination } from '#domain/otp/destination.js';
import { OneTimeCodesService, type CodeTarget } from '#domain/otp/one-time-codes.service.js';
import type { Locale } from '#domain/messages/locale.js';

/**
 * Who a window belongs to: the console session (`sessionId`, the cookie's value), or the user alone
 * when they sign in with a Google ID token on every request and so have no session.
 */
export interface EmailCodeHolder {
  identity: ConsoleIdentity;
  sessionId?: string;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/** `minh@example.com` → `m***@example.com`: enough to know which inbox to open. */
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  return at <= 0 ? '***' : `${email[0]}***${email.slice(at)}`;
}

/**
 * A code from the console user's own sign-in email before a change that affects the business's
 * customers (`EMAIL_CODE_CHANGES`). The real risk is someone other than the user acting in their
 * console, for example from a stolen session; the code goes to an inbox that someone doesn't hold.
 *
 * A right code opens a window of `EMAIL_CODE_WINDOW_MS` for that person, that business and that
 * console session, so several changes in a row need one code. Redis holds it; Redis lost only
 * means asking for a code again.
 */
@Injectable()
export class ConsoleEmailCodeService {
  constructor(
    private readonly codes: OneTimeCodesService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly audit: AuditRepository,
  ) {}

  /** Sends a code to the user's own sign-in email. Any active member of the business may ask. */
  async send(identity: ConsoleIdentity, organizationId: string, locale: Locale, ip?: string): Promise<EmailCodeSent> {
    const organization = this.requireMember(identity, organizationId);
    const issued = await this.codes.issue(
      target(identity, organizationId),
      {
        template: 'otp.sensitive_change',
        locale,
        organizationName: organization.name,
        recipientEmail: identity.user.email,
      },
      { id: identity.user.id, ip },
    );
    return {
      sentTo: maskEmail(identity.user.email),
      expiresAt: issued.expiresAt.toISOString(),
      resendAfter: issued.resendAfter.toISOString(),
    };
  }

  /** Checks the code; a right one opens the window, and is audited. */
  async verify(holder: EmailCodeHolder, organizationId: string, code: unknown): Promise<EmailCodeVerified> {
    this.requireMember(holder.identity, organizationId);
    if (typeof code !== 'string') throw new BadRequestException('code must be the 6-digit code from the email');
    if (!(await this.codes.verify(target(holder.identity, organizationId), code)))
      throw new BadRequestException('That code is wrong or has expired. Check it, or ask for a new code.');
    const verifiedUntil = new Date(Date.now() + EMAIL_CODE_WINDOW_MS);
    await this.redis.set(windowKey(holder, organizationId), '1', 'PX', EMAIL_CODE_WINDOW_MS);
    await this.audit.recordEmailCodeVerified(organizationId.toLowerCase(), holder.identity.user.id);
    return { verifiedUntil: verifiedUntil.toISOString() };
  }

  /** Whether this person, in this session, has an open window for this business. */
  async isOpen(holder: EmailCodeHolder, organizationId: string): Promise<boolean> {
    return (await this.redis.exists(windowKey(holder, organizationId))) === 1;
  }

  /** The user's membership of the business; 403 without one. */
  private requireMember(identity: ConsoleIdentity, organizationId: string) {
    const id = organizationId.toLowerCase();
    const organization = identity.organizations.find((org) => org.organizationId.toLowerCase() === id);
    if (!organization) throw new ForbiddenException('Organization access required');
    return organization;
  }
}

/** The user's own email, bound to the business: a code asked for under one opens no other. */
const target = (identity: ConsoleIdentity, organizationId: string): CodeTarget => ({
  channel: 'EMAIL',
  destination: normalizeDestination('EMAIL', identity.user.email),
  purpose: 'SENSITIVE_CHANGE',
  scope: `organization:${organizationId.toLowerCase()}`,
});

/** The session id is a credential: only its hash is part of the key. */
const windowKey = (holder: EmailCodeHolder, organization: string, organizationId = organization.toLowerCase()) =>
  holder.sessionId
    ? `email-code:session:${hash(holder.sessionId)}:${organizationId}`
    : `email-code:user:${holder.identity.user.id}:${organizationId}`;
