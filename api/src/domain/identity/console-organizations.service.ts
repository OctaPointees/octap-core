import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type {
  ConsoleIdentity,
  ConsoleInvitation,
  CreatedConsoleInvitation,
  InvitationEmailDelivery,
  OrganizationApplicationInput,
  OrganizationProfileInput,
  SignInOriginsDto,
  SignInProfileFieldsDto,
} from '@octap/contracts';
import { normalizeSlug, slugProblem, slugProblemMessage } from '@octap/contracts';
import { portalOrigins } from './member-portal-sign-in.service.js';
import { isLocalOrigin, signInOrigins } from './sign-in-origins.js';
import { emailQueueConfigured, OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import type { OutboundEmailStatus } from '#infra/db/repositories/outbound-emails.repository.js';
import { signInProfileFields } from './sign-in-profile.js';
import {
  type ComposeInvitationEmail,
  type InvitationEmailContext,
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleGoneError,
  ConsoleNotFoundError,
  ConsoleOrganizationsRepository,
  ConsoleValidationError,
} from '#infra/db/repositories/console-organizations.repository.js';
import {
  IDENTITY_FIELDS,
  IdentityInputError,
  identityProblem,
  parseIdentityChange,
} from '#infra/db/organization-identity.rules.js';

const LOGO_URL_MAX_LENGTH = 2048;
/** How long an invitation waits for its email before answering; the worker sends it otherwise. */
const INVITATION_EMAIL_WAIT_MS = 3000;

/** Whether invitations are emailed: SMTP, the queue's key and the console URL the link opens. */
export function invitationEmailsConfigured(): boolean {
  return emailQueueConfigured() && !!process.env.BUSINESS_CONSOLE_URL;
}

const emailDelivery = (status: OutboundEmailStatus | null | undefined): InvitationEmailDelivery | null =>
  !status ? null : status === 'SENT' ? 'SENT' : status === 'FAILED' ? 'FAILED' : 'SENDING';

/** The invitation email: who invites, to what, the link and when it stops working. */
export function invitationEmailText(context: InvitationEmailContext, token: string): { subject: string; text: string } {
  const link = `${process.env.BUSINESS_CONSOLE_URL!.replace(/\/+$/, '')}/?invitation=${token}`;
  const until = context.expiresAt.toISOString().slice(0, 10);
  return {
    subject: `${context.inviterName} invited you to ${context.organizationName} on OctaP`,
    text: [
      `${context.inviterName} invited you to join ${context.organizationName} on OctaP as a Business Developer.`,
      '',
      `Accept the invitation: ${link}`,
      '',
      `Sign in with Google using this email address. The link works once and until ${until}.`,
      "If you didn't expect this invitation, ignore this email.",
    ].join('\n'),
  };
}

/** A display name: 2–160 characters once trimmed. */
function displayName(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length < 2 || value.length > 160)
    throw new BadRequestException('Invalid name: use 2–160 characters');
  return value.trim();
}

/** An `https:` logo URL, or null to remove it. */
function logoUrl(value: unknown): string | null {
  if (value === null) return null;
  const tooLong = `The logo must be an https URL of up to ${LOGO_URL_MAX_LENGTH} characters`;
  if (typeof value !== 'string' || value.length > LOGO_URL_MAX_LENGTH) throw new BadRequestException(tooLong);
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new BadRequestException('The logo must be an https URL');
  }
  if (url.protocol !== 'https:') throw new BadRequestException('The logo must be an https URL');
  // Normalizing can percent-encode characters and make the URL longer: the stored form must fit.
  const normalized = url.toString();
  if (normalized.length > LOGO_URL_MAX_LENGTH) throw new BadRequestException(tooLong);
  return normalized;
}

const SETTINGS = ['voucherApprovalRequired', 'timeZone', 'currency'];

/** A time zone `Intl` knows, by its IANA name (`Asia/Ho_Chi_Minh`, `UTC`). */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 64 || !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** An ISO 4217 code `Intl` knows (`VND`, `USD`). */
export function isCurrency(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value) && Intl.supportedValuesOf('currency').includes(value);
}

@Injectable()
export class ConsoleOrganizationsService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly emails: OutboundEmailsService,
  ) {}
  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('You do not have permission for this organization or operation');
      if (error instanceof ConsoleConflictError) throw new ConflictException(error.message);
      if (error instanceof ConsoleValidationError) throw new BadRequestException(error.message);
      if (error instanceof ConsoleGoneError)
        throw new GoneException('Invitation has expired or is no longer available');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Request or invitation not found');
      throw error;
    }
  }
  apply(userId: string, input: Record<string, unknown>, adminActorId?: string) {
    if (typeof input?.name !== 'string' || input.name.trim().length < 2 || input.name.length > 160)
      throw new BadRequestException('Invalid name');
    const name = input.name.trim();
    let identity;
    try {
      identity = parseIdentityChange(input);
    } catch (error) {
      if (error instanceof IdentityInputError) throw new BadRequestException(error.message);
      throw error;
    }
    const organizationType = identity.organizationType;
    if (!organizationType) throw new BadRequestException('Choose Individual / Household business or Company');
    const problem = identityProblem(
      {
        organizationType,
        legalName: identity.legalName ?? null,
        taxId: identity.taxId ?? null,
        representativeName: identity.representativeName ?? null,
      },
      identity.nationalId !== undefined,
    );
    if (problem) throw new BadRequestException(problem);
    if (typeof input?.slug !== 'string') throw new BadRequestException(slugProblemMessage('INVALID'));
    // The same rules as the resolve route, the check and a rename (OCT-367): `My-Shop` applies as `my-shop`.
    const slug = normalizeSlug(input.slug);
    const slugIssue = slugProblem(slug);
    if (slugIssue) throw new BadRequestException(slugProblemMessage(slugIssue));
    return this.run(async () => ({
      id: await this.organizations.apply(
        userId,
        {
          name,
          legalName: identity.legalName ?? undefined,
          taxId: identity.taxId ?? undefined,
          representativeName: identity.representativeName ?? undefined,
          nationalId: identity.nationalId,
          slug,
          organizationType,
        } satisfies OrganizationApplicationInput,
        adminActorId,
      ),
    }));
  }
  applications(userId: string, platform = false) {
    return this.run(() => this.organizations.applications(userId, platform));
  }
  decide(userId: string, id: string, approve: boolean, reason?: unknown) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000)
      throw new BadRequestException('A review reason is required (up to 1000 characters)');
    return this.run(() =>
      this.organizations.decide(userId, id, approve, typeof reason === 'string' ? reason.trim() : undefined),
    );
  }
  organization(userId: string, orgId: string) {
    return this.run(() => this.organizations.organization(userId, orgId));
  }
  /**
   * Display details only, applied immediately. Legal fields may be re-sent unchanged (the console
   * form sends the whole profile); a changed one is a 400 pointing at `UPDATE_IDENTITY`.
   */
  profile(userId: string, orgId: string, input: Record<string, unknown>) {
    const display: OrganizationProfileInput = {};
    if (input?.name !== undefined) display.name = displayName(input.name);
    if (input?.logoUrl !== undefined) display.logoUrl = logoUrl(input.logoUrl);
    const legal = Object.fromEntries(
      IDENTITY_FIELDS.filter((key) => input?.[key] !== undefined).map((key) => [key, input[key]]),
    );
    for (const [key, value] of Object.entries(legal))
      if (typeof value !== 'string') throw new BadRequestException(`Invalid ${key}`);
    if (display.name === undefined && display.logoUrl === undefined && Object.keys(legal).length === 0)
      throw new BadRequestException('Send a name or logoUrl to update');
    return this.run(async () => {
      await this.organizations.profile(userId, orgId, display, legal);
      return { updated: true };
    });
  }
  /**
   * Owner only: a new slug, applied at once (OCT-367). Normalized and checked like an application's;
   * the repository refuses it when unchanged, taken or changed too often.
   */
  changeSlug(userId: string, orgId: string, input: Record<string, unknown>) {
    if (typeof input?.slug !== 'string') throw new BadRequestException(slugProblemMessage('INVALID'));
    const slug = normalizeSlug(input.slug);
    const problem = slugProblem(slug);
    if (problem) throw new BadRequestException(slugProblemMessage(problem));
    return this.run(() => this.organizations.changeSlug(userId, orgId, slug));
  }
  /** Owner only: voucher approval, the time zone and the currency, one or more at a time. */
  settings(userId: string, orgId: string, input: Record<string, unknown>) {
    const keys = Object.keys(input ?? {});
    const unknown = keys.filter((key) => !SETTINGS.includes(key));
    if (!input || keys.length === 0 || unknown.length > 0)
      throw new BadRequestException(`Send one or more of ${SETTINGS.join(', ')}`);
    if (input.voucherApprovalRequired !== undefined && typeof input.voucherApprovalRequired !== 'boolean')
      throw new BadRequestException('Send voucherApprovalRequired as true or false');
    if (input.timeZone !== undefined && !isTimeZone(input.timeZone))
      throw new BadRequestException('timeZone must be an IANA time zone, e.g. Asia/Ho_Chi_Minh');
    if (input.currency !== undefined && !isCurrency(input.currency))
      throw new BadRequestException('currency must be an ISO 4217 code, e.g. VND');
    return this.run(async () => {
      await this.organizations.settings(userId, orgId, {
        ...(input.voucherApprovalRequired !== undefined
          ? { voucherApprovalRequired: input.voucherApprovalRequired as boolean }
          : {}),
        ...(input.timeZone !== undefined ? { timeZone: input.timeZone as string } : {}),
        ...(input.currency !== undefined ? { currency: input.currency as string } : {}),
      });
      return { updated: true };
    });
  }
  /** Where a customer's sign-in may be delivered (OCT-394). Owner or Business Developer. */
  signInOrigins(userId: string, orgId: string): Promise<SignInOriginsDto> {
    return this.run(async () => ({ origins: await this.organizations.signInOrigins(userId, orgId) }));
  }
  /** Replaces the list. Each entry is an origin: https, or http on localhost for development. */
  setSignInOrigins(userId: string, orgId: string, input: Record<string, unknown>): Promise<SignInOriginsDto> {
    if (!input || typeof input !== 'object' || Object.keys(input).some((key) => key !== 'origins'))
      throw new BadRequestException('Send origins, the full list of allowed origins');
    const origins = signInOrigins(input.origins);
    return this.run(async () => ({
      origins: await this.organizations.setSignInOrigins(userId, orgId, origins, isLocalOrigin, portalOrigins()),
    }));
  }
  /** What the sign-in page asks a new customer for besides name and phone. Owner or Business Developer. */
  signInProfileFields(userId: string, orgId: string): Promise<SignInProfileFieldsDto> {
    return this.run(async () => ({ fields: await this.organizations.signInProfileFields(userId, orgId) }));
  }
  /** Replaces the list: `DATE_OF_BIRTH`, `GENDER`, `ADDRESS`, any of them. Customers may leave each empty. */
  setSignInProfileFields(
    userId: string,
    orgId: string,
    input: Record<string, unknown>,
  ): Promise<SignInProfileFieldsDto> {
    if (!input || typeof input !== 'object' || Object.keys(input).some((key) => key !== 'fields'))
      throw new BadRequestException('Send fields, the full list of details to ask for');
    const fields = signInProfileFields(input.fields);
    return this.run(async () => ({
      fields: await this.organizations.setSignInProfileFields(userId, orgId, fields),
    }));
  }
  staff(userId: string, orgId: string) {
    return this.run(() => this.organizations.staff(userId, orgId));
  }
  staffAccess(userId: string, orgId: string, targetId: string, input: Record<string, unknown>) {
    if (
      (input?.status !== 'ACTIVE' && input?.status !== 'SUSPENDED') ||
      Object.keys(input).some((key) => key !== 'status')
    )
      throw new BadRequestException('Only ACTIVE or SUSPENDED Developer access can be changed');
    return this.run(async () => {
      await this.organizations.staffAccess(userId, orgId, targetId, input.status as 'ACTIVE' | 'SUSPENDED');
      return { updated: true };
    });
  }
  bootstrapOwner(userId: string, orgId: string, targetId: string) {
    return this.run(async () => {
      await this.organizations.bootstrapOwner(userId, orgId, targetId);
      return { created: true };
    });
  }
  invite(userId: string, orgId: string, input: Record<string, unknown>): Promise<CreatedConsoleInvitation> {
    if (
      typeof input?.email !== 'string' ||
      input.email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim()) ||
      (input.persona !== undefined && input.persona !== 'BUSINESS_DEVELOPER')
    )
      throw new BadRequestException('A valid email and Business Developer invitation are required');
    const email = input.email.trim().toLowerCase();
    return this.run(async () => {
      const token = randomBytes(32).toString('hex');
      const row = await this.organizations.invite(
        userId,
        orgId,
        email,
        token,
        invitationEmailsConfigured() ? this.composer(email, token) : null,
      );
      return this.created(row, token);
    });
  }
  /**
   * Emails a pending invitation again, with a new link: the old one stops working. Needs email to be
   * set up here; otherwise the Owner shares the link from a new invitation.
   */
  resendInvitation(userId: string, orgId: string, invitationId: string): Promise<CreatedConsoleInvitation> {
    if (!invitationEmailsConfigured())
      throw new ServiceUnavailableException(
        'Invitation emails are not set up here (SMTP_*, OUTBOUND_EMAIL_KEY, BUSINESS_CONSOLE_URL). Share the link instead.',
      );
    return this.run(async () => {
      const token = randomBytes(32).toString('hex');
      const pending = await this.organizations.invitationEmail(userId, orgId, invitationId);
      const row = await this.organizations.resendInvitation(
        userId,
        orgId,
        invitationId,
        token,
        this.composer(pending, token),
      );
      return this.created(row, token);
    });
  }
  invitationList(userId: string, orgId: string): Promise<ConsoleInvitation[]> {
    return this.run(async () => {
      const rows = await this.organizations.invitationList(userId, orgId);
      const delivery = await this.organizations.invitationEmailStatus(rows.map((row) => row.id));
      return rows.map((row) => ({
        ...row,
        status: row.status === 'PENDING' && row.expiresAt.getTime() <= Date.now() ? 'EXPIRED' : row.status,
        expiresAt: row.expiresAt.toISOString(),
        persona: 'BUSINESS_DEVELOPER' as const,
        emailDelivery: emailDelivery(delivery.get(row.id)),
      }));
    });
  }
  /** The queued email for an invitation to `to`, with the link for `token`. */
  private composer(to: string, token: string): NonNullable<ComposeInvitationEmail> {
    return (context) =>
      this.emails.compose(
        { to, ...invitationEmailText(context, token) },
        { organizationId: context.organizationId, invitationId: context.invitationId },
      );
  }
  /** An invitation as created or resent: its email is tried for a moment before answering. */
  private async created(
    row: { id: string; email: string; status: ConsoleInvitation['status']; expiresAt: Date; emailId: string | null },
    token: string,
  ): Promise<CreatedConsoleInvitation> {
    const status = row.emailId ? await this.emails.tryNow(row.emailId, INVITATION_EMAIL_WAIT_MS) : null;
    return {
      id: row.id,
      email: row.email,
      status: row.status,
      expiresAt: row.expiresAt.toISOString(),
      persona: 'BUSINESS_DEVELOPER' as const,
      emailDelivery: emailDelivery(status),
      token,
    };
  }
  revoke(userId: string, orgId: string, id: string) {
    return this.run(async () => {
      await this.organizations.revoke(userId, orgId, id);
      return { revoked: true };
    });
  }
  accept(identity: ConsoleIdentity, token: string) {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new NotFoundException('Invitation not found');
    return this.run(() => this.organizations.accept(identity, token));
  }
}
