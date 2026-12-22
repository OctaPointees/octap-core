import { emailApplicationDecision } from './application-email.js';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { OrganizationVerificationsRepository } from '#infra/db/repositories/organization-verifications.repository.js';
import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { checkRateLimit } from '#infra/auth/rate-limit.util.js';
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
import {
  PHONE_REQUIRED,
  type ConsoleSetupSummary,
  type PhoneRequiredError,
  type RegisteredBusiness,
} from '@octap/contracts';
import { emailCodeRequiredBody } from './email-code-changes.js';
import { BusinessRegistryClient } from '#infra/clients/vietqr/business-registry.client.js';
import { WebsiteProbeClient, sameSite } from '#infra/clients/web/website-probe.client.js';
import { portalOrigins } from './member-portal-sign-in.service.js';
import { OnboardingMonitorService, refusalCode } from './onboarding-monitor.service.js';
import { isLocalOrigin, signInOrigins } from './sign-in-origins.js';
import { emailQueueConfigured, OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import type { OutboundEmailStatus } from '#infra/db/repositories/outbound-emails.repository.js';
import { signInProfileFields } from './sign-in-profile.js';
import {
  type ComposeInvitationEmail,
  type InvitationEmailContext,
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleEmailCodeRequiredError,
  ConsoleGoneError,
  ConsoleNotFoundError,
  ConsoleOrganizationsRepository,
  ConsolePhoneRequiredError,
  ConsoleValidationError,
  type StaffChange,
} from '#infra/db/repositories/console-organizations.repository.js';
import {
  IDENTITY_FIELDS,
  IdentityInputError,
  NATIONAL_ID_PATTERN,
  TAX_ID_PATTERN,
  identityProblem,
  parseIdentityChange,
} from '#infra/db/organization-identity.rules.js';
import { renderInvitationEmail } from '#domain/messages/invitation-email.js';
import { DEFAULT_LOCALE, type Locale } from '#domain/messages/locale.js';

const LOGO_URL_MAX_LENGTH = 2048;
/**
 * Onboarding lookups one person may make a minute: the details check, the register lookup and an
 * application (each fetches pages or asks the register). Enough to fix a typo several times, too few
 * to sweep CCCDs or tax IDs, or to use Core to fetch pages or VietQR's register (which could block
 * Core) at will. The same figure as the eKYC attempts a minute would never need.
 */
export const ONBOARDING_CHECKS_PER_MINUTE = 10;
/**
 * Register lookups one person may make a minute, kept apart from the checks above: the form looks a tax
 * ID up as soon as a whole one is typed, so fixing a typo shouldn't use up the details check. Twice the
 * checks, still far too few to sweep the register.
 */
export const TAX_ID_LOOKUPS_PER_MINUTE = 20;
/** How long an invitation waits for its email before answering; the worker sends it otherwise. */
const INVITATION_EMAIL_WAIT_MS = 3000;

/** Whether invitations are emailed: SMTP, the queue's key and the console URL the link opens. */
export function invitationEmailsConfigured(): boolean {
  return emailQueueConfigured() && !!process.env.BUSINESS_CONSOLE_URL;
}

const emailDelivery = (status: OutboundEmailStatus | null | undefined): InvitationEmailDelivery | null =>
  !status ? null : status === 'SENT' ? 'SENT' : status === 'FAILED' ? 'FAILED' : 'SENDING';

/**
 * The invitation email to `to` (domain/messages): who invites, to what, as which role, the link and
 * when it stops working, in the inviter's language.
 */
export function invitationEmail(context: InvitationEmailContext, token: string, to: string, locale: Locale) {
  return renderInvitationEmail({
    locale,
    organizationName: context.organizationName,
    inviterName: context.inviterName,
    role: context.role,
    recipientEmail: to,
    link: `${process.env.BUSINESS_CONSOLE_URL!.replace(/\/+$/, '')}/?invitation=${token}`,
    expiresAt: context.expiresAt,
  });
}

/** An invitation's role as the console names it. */
const personaOf = (role: string): ConsoleInvitation['persona'] =>
  role === 'OWNER' ? 'BUSINESS_OWNER' : 'BUSINESS_DEVELOPER';

/** A display name: 2–160 characters once trimmed. */
function displayName(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length < 2 || value.length > 160)
    throw new BadRequestException('Invalid name: use 2–160 characters');
  return value.trim();
}

/** An `https:` logo URL, or null to remove it. */
function logoUrl(value: unknown): string | null {
  if (value === null) return null;
  return httpsUrl(value, 'The logo');
}

/** An `https:` URL of up to 2048 characters, normalized; `what` names it in the error. */
function httpsUrl(value: unknown, what: string): string {
  const tooLong = `${what} must be an https URL of up to ${LOGO_URL_MAX_LENGTH} characters`;
  if (typeof value !== 'string' || value.length > LOGO_URL_MAX_LENGTH) throw new BadRequestException(tooLong);
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new BadRequestException(`${what} must be an https URL`);
  }
  if (url.protocol !== 'https:') throw new BadRequestException(`${what} must be an https URL`);
  // Normalizing can percent-encode characters and make the URL longer: the stored form must fit.
  const normalized = url.toString();
  if (normalized.length > LOGO_URL_MAX_LENGTH) throw new BadRequestException(tooLong);
  return normalized;
}

const DESCRIPTION_MAX_LENGTH = 1000;

/** What the business does: required, trimmed, 1 to 1000 characters. It can be changed, never removed. */
function description(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '')
    throw new BadRequestException('Describe what your business does');
  if (value.trim().length > DESCRIPTION_MAX_LENGTH)
    throw new BadRequestException(`The description must be up to ${DESCRIPTION_MAX_LENGTH} characters`);
  return value.trim();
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

/**
 * A company the national register lists as operating ("NNT đang hoạt động"). Paused, stopped, closed
 * or not at its address: refused, in the register's own words. An entry with no status: let through,
 * the certificate review still sees it.
 */
const requireOperating = (business: { status: string | null }) => {
  if (business.status && !/đang hoạt động/i.test(business.status.normalize('NFC')))
    throw new BadRequestException(
      `The national business register lists this company as “${business.status}”: only an operating company can apply`,
    );
};

/** The business's website: required, an `https:` page the terms of use sit on. */
const requiredWebsite = (value: unknown): string => {
  if (value === undefined || value === null || value === '') throw new BadRequestException('Add your website');
  return httpsUrl(value, 'The website');
};

@Injectable()
export class ConsoleOrganizationsService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly emails: OutboundEmailsService,
    private readonly registry: BusinessRegistryClient,
    private readonly probe: WebsiteProbeClient,
    @Optional() private readonly monitor?: OnboardingMonitorService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
    @Optional() private readonly verifications?: OrganizationVerificationsRepository,
  ) {}

  /**
   * One onboarding lookup against the person's per-minute allowance; fails closed when Redis is
   * unreachable. Skipped only when no client is injected, which happens in unit tests alone.
   */
  private async throttle(userId: string, bucket: 'check' | 'tax-id' = 'check'): Promise<void> {
    if (!this.redis) return;
    const limit =
      bucket === 'tax-id'
        ? await checkRateLimit(this.redis, `onboarding-tax-id:${userId}`, TAX_ID_LOOKUPS_PER_MINUTE)
        : await checkRateLimit(this.redis, `onboarding-check:${userId}`, ONBOARDING_CHECKS_PER_MINUTE);
    if (limit === 'exceeded')
      throw new HttpException('Too many checks; wait a minute and try again', HttpStatus.TOO_MANY_REQUESTS);
    if (limit === 'unavailable')
      throw new ServiceUnavailableException('Rate limiting is temporarily unavailable; refusing to fail open');
  }

  /**
   * The website and the terms of use page must be real pages with content, and the terms on the
   * website's domain. Throws a 400 naming what is wrong.
   */
  private async requireSites(website: string | null | undefined, termsUrl: string | null | undefined) {
    if (website && termsUrl && !sameSite(website, termsUrl))
      throw new BadRequestException('The terms of use page must be on the same domain as your website');
    const problems = await Promise.all([
      website ? this.probe.problem(website, 'The website') : null,
      termsUrl ? this.probe.problem(termsUrl, 'The terms of use page') : null,
    ]);
    const problem = problems.find((item) => item !== null);
    if (problem) throw new BadRequestException(problem);
  }

  /**
   * `POST /v1/console/organization-requests/check`: the application form's check of its details step,
   * before the person goes on: the website and terms pages, and a tax ID or CCCD no other account has
   * (and, once the person's identity is verified, a household CCCD that is theirs). Applying checks
   * all of it again.
   */
  async applicationCheck(userId: string, input: Record<string, unknown>): Promise<{ ok: true }> {
    await this.throttle(userId);
    // Each result is kept for the onboarding monitor: where the details step stops people, and why.
    try {
      await this.checkApplication(userId, input);
    } catch (error) {
      await this.monitor?.record({ userId, step: 'DETAILS_CHECKED', outcome: 'REFUSED', detail: refusalCode(error) });
      throw error;
    }
    await this.monitor?.record({ userId, step: 'DETAILS_CHECKED' });
    return { ok: true };
  }
  private async checkApplication(userId: string, input: Record<string, unknown>): Promise<void> {
    if (input?.termsUrl === undefined || input.termsUrl === null || input.termsUrl === '')
      throw new BadRequestException('Add the link to your terms of use');
    const termsUrl = httpsUrl(input.termsUrl, 'The terms of use link');
    const website = requiredWebsite(input?.website);
    const taxId = typeof input?.taxId === 'string' && input.taxId.trim() ? input.taxId.trim() : undefined;
    if (taxId && !TAX_ID_PATTERN.test(taxId)) throw new BadRequestException('Invalid tax ID');
    const nationalId =
      typeof input?.nationalId === 'string' && input.nationalId.trim() ? input.nationalId.trim() : undefined;
    if (nationalId && !NATIONAL_ID_PATTERN.test(nationalId))
      throw new BadRequestException('The CCCD must be 12 digits');
    // The account's own details first: cheap, and no page is fetched for an application that can't go on.
    await this.run(() => this.organizations.requireIdentifiersFree(userId, { taxId, nationalId }));
    // As applying does: a tax ID the register lacks, or a company no longer operating, can't apply.
    // The register being down stops no one: a System Admin fills the company in from it later.
    if (taxId) await this.operatingBusiness(taxId);
    await this.requireSites(website, termsUrl);
  }

  /**
   * The register's entry for a company that may apply: in the register, and operating. `null` when
   * the register can't be reached (and no earlier answer is kept): the application goes on without
   * its legal name and address, and can't be approved until a System Admin fills them in from it.
   */
  private async operatingBusiness(taxId: string): Promise<RegisteredBusiness | null> {
    const registered = await this.registry.lookup(taxId);
    if (!registered) return null;
    if (!registered.found) throw new BadRequestException('This tax ID is not in the national business register');
    requireOperating(registered.business);
    return registered.business;
  }

  /**
   * `POST /v1/platform/organizations/:id/register`: a System Admin fills in, from the national
   * register, the legal name and address of a company that applied while it was down. 503 while it
   * still is; 400 when it lacks the tax ID or lists the company as not operating (reject it then).
   */
  async fillFromRegister(adminId: string, organizationId: string) {
    const { taxId } = await this.run(() => this.organizations.registerTarget(adminId, organizationId));
    const business = await this.operatingBusiness(taxId);
    if (!business)
      throw new ServiceUnavailableException('The national business register still can’t be reached: try again later');
    return this.run(() =>
      this.organizations.fillFromRegister(adminId, organizationId, taxId, {
        legalName: business.name,
        address: business.address,
      }),
    );
  }
  /**
   * A company as the national tax register lists it, for the application form to fill in its name
   * and address. 404 when the register has no such tax ID, 503 when it can't be reached.
   */
  async registeredBusiness(userId: string, taxId: string): Promise<RegisteredBusiness> {
    const id = taxId.trim();
    if (!TAX_ID_PATTERN.test(id)) throw new BadRequestException('Invalid tax ID');
    // Only an account with room under its limit asks the register. Not its phone or name yet: the
    // application form asks those after this step, and applying requires them.
    await this.run(() => this.organizations.requireApplicantReady(userId, false));
    await this.throttle(userId, 'tax-id');
    const result = await this.registry.lookup(id);
    if (!result)
      throw new ServiceUnavailableException('The national business register could not be reached; try again');
    if (!result.found) throw new NotFoundException('This tax ID is not in the national business register');
    return result.business;
  }
  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('You do not have permission for this organization or operation');
      if (error instanceof ConsoleEmailCodeRequiredError)
        throw new ForbiddenException(emailCodeRequiredBody(error.change));
      if (error instanceof ConsolePhoneRequiredError) {
        const body: PhoneRequiredError = {
          statusCode: 409,
          error: 'Conflict',
          code: PHONE_REQUIRED,
          message: error.message,
        };
        throw new ConflictException(body);
      }
      if (error instanceof ConsoleConflictError) throw new ConflictException(error.message);
      if (error instanceof ConsoleValidationError) throw new BadRequestException(error.message);
      if (error instanceof ConsoleGoneError)
        throw new GoneException('Invitation has expired or is no longer available');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Request or invitation not found');
      throw error;
    }
  }
  async apply(userId: string, input: Record<string, unknown>, adminActorId?: string) {
    // The account may apply at all before the register is asked or a page fetched; then the
    // per-minute allowance (B2).
    const ready = async () => {
      await this.run(() => this.organizations.requireApplicantReady(userId, !adminActorId));
      if (!adminActorId) await this.throttle(userId);
    };
    const application = await this.validApplication(input, ready);
    return this.run(async () => this.organizations.apply(userId, application, adminActorId));
  }
  /**
   * `PUT /v1/console/organization-requests/:id`: the applicant changes their waiting application,
   * checked like a new one (2026-12-21). Its type stays; a household's CCCD is kept when none is sent.
   */
  async editApplication(userId: string, requestId: string, input: Record<string, unknown>) {
    const application = await this.validApplication(input, () => this.throttle(userId));
    return this.run(() => this.organizations.editApplication(userId, requestId, application));
  }
  /** `POST /v1/console/organization-requests/:id/withdraw`: the applicant withdraws their waiting application. */
  withdrawApplication(userId: string, requestId: string) {
    return this.run(() => this.organizations.withdrawApplication(userId, requestId));
  }
  /**
   * An application's details, checked and normalized: a new one's or a changed one's. `ready` runs
   * once the body itself is sound, before the register is asked or a page fetched.
   */
  private async validApplication(
    input: Record<string, unknown>,
    ready: () => Promise<void>,
  ): Promise<OrganizationApplicationInput> {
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
    await ready();
    // A company's name and address are the register's, never typed. With the register down they stay
    // empty, and the application waits for a System Admin to fill them in from it.
    const company = organizationType === 'COMPANY';
    const business = company && identity.taxId ? await this.operatingBusiness(identity.taxId) : null;
    const awaitingRegister = company && Boolean(identity.taxId) && !business;
    const legalName = company ? (business?.name ?? undefined) : (identity.legalName ?? undefined);
    const registeredAddress = business?.address ?? undefined;
    const problem = identityProblem(
      {
        organizationType,
        // Only for the rules' sake: nothing typed stands in for the register's name.
        legalName: legalName ?? (awaitingRegister ? 'awaiting the register' : null),
        taxId: identity.taxId ?? null,
        representativeName: identity.representativeName ?? null,
      },
      identity.nationalId !== undefined,
    );
    if (problem) throw new BadRequestException(problem);
    // A household's CCCD is required unless the owner's identity is verified already, which only the
    // repository knows. A company's legal representative is the account holder: no name is typed.
    const website = requiredWebsite(input?.website);
    if (input.termsUrl === undefined || input.termsUrl === null || input.termsUrl === '')
      throw new BadRequestException('Add the link to your terms of use');
    const termsUrl = httpsUrl(input.termsUrl, 'The terms of use link');
    const about = description(input.description);
    await this.requireSites(website, termsUrl);
    if (typeof input?.slug !== 'string') throw new BadRequestException(slugProblemMessage('INVALID'));
    // The same rules as the resolve route, the check and a rename (OCT-367): `My-Shop` applies as `my-shop`.
    const slug = normalizeSlug(input.slug);
    const slugIssue = slugProblem(slug);
    if (slugIssue) throw new BadRequestException(slugProblemMessage(slugIssue));
    return {
      name,
      legalName,
      taxId: identity.taxId ?? undefined,
      representativeName: organizationType === 'COMPANY' ? undefined : (identity.representativeName ?? undefined),
      nationalId: identity.nationalId,
      slug,
      organizationType,
      termsUrl,
      description: about,
      address: registeredAddress,
      website,
    };
  }
  applications(userId: string, platform = false, applicant?: string) {
    return this.run(() => this.organizations.applications(userId, platform, applicant));
  }
  decide(userId: string, id: string, approve: boolean, reason?: unknown) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000)
      throw new BadRequestException('A review reason is required (up to 1000 characters)');
    // Approving one whose identity check waits for a System Admin decides the check too.
    return this.run(async () => {
      const decided =
        (approve && (await this.verifications?.approveApplicationInReview(userId, id, reason.trim()))) ||
        (await this.organizations.decide(userId, id, approve, reason.trim()));
      await emailApplicationDecision(this.organizations, this.emails, id);
      return decided;
    });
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
    if (input?.termsUrl !== undefined) display.termsUrl = httpsUrl(input.termsUrl, 'The terms of use link');
    if (input?.description !== undefined) display.description = description(input.description);
    // Required like the terms: it can be changed, not removed.
    if (input?.website !== undefined) display.website = requiredWebsite(input.website);
    const legal = Object.fromEntries(
      IDENTITY_FIELDS.filter((key) => input?.[key] !== undefined).map((key) => [key, input[key]]),
    );
    for (const [key, value] of Object.entries(legal))
      if (typeof value !== 'string') throw new BadRequestException(`Invalid ${key}`);
    if (Object.keys(display).length === 0 && Object.keys(legal).length === 0)
      throw new BadRequestException('Send a name, logoUrl, termsUrl, description or website to update');
    return this.run(async () => {
      if (display.termsUrl !== undefined || display.website !== undefined) {
        // The pair as it will stand: the terms on the website's domain, both real pages.
        const current = await this.organizations.organization(userId, orgId);
        const website = display.website !== undefined ? display.website : current.website;
        const termsUrl = display.termsUrl ?? current.termsUrl;
        if (website && termsUrl && !sameSite(website, termsUrl))
          throw new BadRequestException('The terms of use page must be on the same domain as your website');
        await this.requireSites(display.website ?? undefined, display.termsUrl);
      }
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
  /** What the organization has set up so far, for the console's "Get started" strip. */
  setupSummary(userId: string, orgId: string): Promise<ConsoleSetupSummary> {
    return this.run(() => this.organizations.setupSummary(userId, orgId));
  }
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
  /**
   * One change an Owner makes to another member: `{ status }` suspends or restores them, `{ persona }`
   * makes them an Owner or a Business Developer. Only the founder changes another Owner.
   * `emailCodeOpen` says whether the user checked an email code just now, for suspending an Owner.
   */
  staffAccess(
    userId: string,
    orgId: string,
    targetId: string,
    input: Record<string, unknown>,
    emailCodeOpen: () => Promise<boolean> = async () => false,
  ) {
    const keys = input && typeof input === 'object' ? Object.keys(input) : [];
    let change: StaffChange;
    if (keys.length === 1 && (input.status === 'ACTIVE' || input.status === 'SUSPENDED'))
      change = { status: input.status };
    else if (keys.length === 1 && (input.persona === 'BUSINESS_OWNER' || input.persona === 'BUSINESS_DEVELOPER'))
      change = { role: input.persona === 'BUSINESS_OWNER' ? 'OWNER' : 'BUSINESS_DEVELOPER' };
    else
      throw new BadRequestException(
        'Send one change: status ACTIVE or SUSPENDED, or persona BUSINESS_OWNER or BUSINESS_DEVELOPER',
      );
    return this.run(async () => {
      await this.organizations.staffAccess(userId, orgId, targetId, change, emailCodeOpen);
      return { updated: true };
    });
  }
  bootstrapOwner(userId: string, orgId: string, targetId: string) {
    return this.run(async () => {
      await this.organizations.bootstrapOwner(userId, orgId, targetId);
      return { created: true };
    });
  }
  invite(
    userId: string,
    orgId: string,
    input: Record<string, unknown>,
    locale: Locale = DEFAULT_LOCALE,
  ): Promise<CreatedConsoleInvitation> {
    if (
      typeof input?.email !== 'string' ||
      input.email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim()) ||
      (input.persona !== undefined && input.persona !== 'BUSINESS_DEVELOPER' && input.persona !== 'BUSINESS_OWNER')
    )
      throw new BadRequestException('Send a valid email, and persona BUSINESS_DEVELOPER or BUSINESS_OWNER');
    const email = input.email.trim().toLowerCase();
    const role = input.persona === 'BUSINESS_OWNER' ? 'OWNER' : 'BUSINESS_DEVELOPER';
    return this.run(async () => {
      const token = randomBytes(32).toString('hex');
      const row = await this.organizations.invite(
        userId,
        orgId,
        email,
        token,
        role,
        invitationEmailsConfigured() ? this.composer(email, token, locale) : null,
      );
      return this.created(row, token);
    });
  }
  /**
   * Emails a pending invitation again, with a new link: the old one stops working. Needs email to be
   * set up here; otherwise the Owner shares the link from a new invitation.
   */
  resendInvitation(
    userId: string,
    orgId: string,
    invitationId: string,
    locale: Locale = DEFAULT_LOCALE,
  ): Promise<CreatedConsoleInvitation> {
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
        this.composer(pending, token, locale),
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
        persona: personaOf(row.role),
        emailDelivery: emailDelivery(delivery.get(row.id)),
      }));
    });
  }
  /** The queued email for an invitation to `to`, with the link for `token`, in `locale`. */
  private composer(to: string, token: string, locale: Locale): NonNullable<ComposeInvitationEmail> {
    return (context) => {
      const { subject, text, html } = invitationEmail(context, token, to, locale);
      return this.emails.compose(
        { to, subject, text, html },
        { organizationId: context.organizationId, invitationId: context.invitationId },
      );
    };
  }
  /** An invitation as created or resent: its email is tried for a moment before answering. */
  private async created(
    row: {
      id: string;
      email: string;
      role: string;
      status: ConsoleInvitation['status'];
      expiresAt: Date;
      emailId: string | null;
    },
    token: string,
  ): Promise<CreatedConsoleInvitation> {
    const status = row.emailId ? await this.emails.tryNow(row.emailId, INVITATION_EMAIL_WAIT_MS) : null;
    return {
      id: row.id,
      email: row.email,
      status: row.status,
      expiresAt: row.expiresAt.toISOString(),
      persona: personaOf(row.role),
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
