import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleEmailCodeService } from '#domain/identity/console-email-code.service.js';
import { ConsoleOrganizationsService } from '#domain/identity/console-organizations.service.js';
import { localeFrom } from '#domain/messages/locale.js';
import { ConsoleAccessGuard, McpWritable, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type {
  ChangeOrganizationSlugBodyDto,
  ConsoleInvitationBodyDto,
  ConsoleStaffAccessBodyDto,
  OrganizationApplicationBodyDto,
  OrganizationProfileBodyDto,
  OrganizationSettingsBodyDto,
  ReviewDecisionBodyDto,
} from '../dto/console.dto.js';
import type { SignInOriginsBodyDto, SignInProfileFieldsBodyDto } from '../dto/identity.dto.js';
import type {
  ConsoleSetupSummary,
  OrganizationApplicationCreated,
  OrganizationApplicationWithdrawn,
} from '@octap/contracts';

@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console')
export class ConsoleOrganizationsController {
  constructor(
    private readonly organizations: ConsoleOrganizationsService,
    private readonly emailCodes: ConsoleEmailCodeService,
  ) {}
  @Post('organization-requests')
  @Header('Cache-Control', 'no-store')
  apply(@Req() request: ConsoleRequest, @Body() body: OrganizationApplicationBodyDto) {
    return this.organizations.apply(request.consoleIdentity.user.id, body);
  }
  @Get('organization-requests')
  @Header('Cache-Control', 'no-store')
  applications(@Req() request: ConsoleRequest) {
    return this.organizations.applications(request.consoleIdentity.user.id);
  }
  /** The applicant changes their waiting application, until its eKYC passes (2026-12-21). */
  @Put('organization-requests/:id')
  @Header('Cache-Control', 'no-store')
  editApplication(
    @Req() request: ConsoleRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: OrganizationApplicationBodyDto,
  ): Promise<OrganizationApplicationCreated> {
    return this.organizations.editApplication(request.consoleIdentity.user.id, id, body);
  }
  /** The applicant withdraws their waiting application: its slug and place under the limit are free again. */
  @Post('organization-requests/:id/withdraw')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  withdrawApplication(
    @Req() request: ConsoleRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<OrganizationApplicationWithdrawn> {
    return this.organizations.withdrawApplication(request.consoleIdentity.user.id, id);
  }
  @Get('organizations/:organizationId')
  @Header('Cache-Control', 'no-store')
  organization(@Req() request: ConsoleRequest, @Param('organizationId', ParseUUIDPipe) orgId: string) {
    return this.organizations.organization(request.consoleIdentity.user.id, orgId);
  }
  @Patch('organizations/:organizationId/profile')
  @McpWritable({ type: 'organization', param: 'organizationId' })
  profile(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: OrganizationProfileBodyDto,
  ) {
    return this.organizations.profile(request.consoleIdentity.user.id, orgId, body);
  }
  /**
   * Owner only: changes the slug at once, with no review (OCT-367). The old slug redirects to the new
   * one for 90 days. Not open to MCP: an address change is the Owner's own decision.
   */
  @Put('organizations/:organizationId/slug')
  @Header('Cache-Control', 'no-store')
  changeSlug(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: ChangeOrganizationSlugBodyDto,
  ) {
    return this.organizations.changeSlug(request.consoleIdentity.user.id, orgId, body);
  }
  @Patch('organizations/:organizationId/settings')
  @McpWritable({ type: 'organization', param: 'organizationId' })
  settings(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: OrganizationSettingsBodyDto,
  ) {
    return this.organizations.settings(request.consoleIdentity.user.id, orgId, body);
  }
  /**
   * What the organization has set up so far (points rules, API key, webhook, levels, voucher,
   * campaign, team, sign-in origin), each with whether its plan includes it. Owner or Business Developer.
   */
  @Get('organizations/:organizationId/setup')
  @Header('Cache-Control', 'no-store')
  setupSummary(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<ConsoleSetupSummary> {
    return this.organizations.setupSummary(request.consoleIdentity.user.id, orgId);
  }
  /** The pages allowed to receive a customer's sign-in (OCT-394). Owner or Business Developer. */
  @Get('organizations/:organizationId/sign-in-origins')
  @Header('Cache-Control', 'no-store')
  signInOrigins(@Req() request: ConsoleRequest, @Param('organizationId', ParseUUIDPipe) orgId: string) {
    return this.organizations.signInOrigins(request.consoleIdentity.user.id, orgId);
  }
  /** Replaces the whole list. */
  @Put('organizations/:organizationId/sign-in-origins')
  @Header('Cache-Control', 'no-store')
  setSignInOrigins(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: SignInOriginsBodyDto,
  ) {
    return this.organizations.setSignInOrigins(
      request.consoleIdentity.user.id,
      orgId,
      body as unknown as Record<string, unknown>,
    );
  }
  /** What the sign-in page asks a new customer for besides name and phone. Owner or Business Developer. */
  @Get('organizations/:organizationId/sign-in-profile-fields')
  @Header('Cache-Control', 'no-store')
  signInProfileFields(@Req() request: ConsoleRequest, @Param('organizationId', ParseUUIDPipe) orgId: string) {
    return this.organizations.signInProfileFields(request.consoleIdentity.user.id, orgId);
  }
  /** Replaces the list. */
  @Put('organizations/:organizationId/sign-in-profile-fields')
  @Header('Cache-Control', 'no-store')
  setSignInProfileFields(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: SignInProfileFieldsBodyDto,
  ) {
    return this.organizations.setSignInProfileFields(
      request.consoleIdentity.user.id,
      orgId,
      body as unknown as Record<string, unknown>,
    );
  }
  @Get('organizations/:organizationId/staff')
  @Header('Cache-Control', 'no-store')
  staff(@Req() request: ConsoleRequest, @Param('organizationId', ParseUUIDPipe) orgId: string) {
    return this.organizations.staff(request.consoleIdentity.user.id, orgId);
  }
  @Patch('organizations/:organizationId/staff/:userId')
  @Header('Cache-Control', 'no-store')
  staffAccess(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() body: ConsoleStaffAccessBodyDto,
  ) {
    const holder = { identity: request.consoleIdentity, sessionId: request.consoleSessionId };
    return this.organizations.staffAccess(request.consoleIdentity.user.id, orgId, userId, body, () =>
      this.emailCodes.isOpen(holder, orgId),
    );
  }
  @Post('organizations/:organizationId/invitations')
  @Header('Cache-Control', 'no-store')
  invite(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: ConsoleInvitationBodyDto,
  ) {
    // Written in the inviter's language: the invitee's isn't known yet.
    return this.organizations.invite(
      request.consoleIdentity.user.id,
      orgId,
      body,
      localeFrom(request.headers['accept-language']),
    );
  }
  @Get('organizations/:organizationId/invitations')
  @Header('Cache-Control', 'no-store')
  invitations(@Req() request: ConsoleRequest, @Param('organizationId', ParseUUIDPipe) orgId: string) {
    return this.organizations.invitationList(request.consoleIdentity.user.id, orgId);
  }
  /** Emails a pending invitation again with a new link; the old link stops working. Owner only. */
  @Post('organizations/:organizationId/invitations/:id/resend')
  @Header('Cache-Control', 'no-store')
  resendInvitation(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.organizations.resendInvitation(
      request.consoleIdentity.user.id,
      orgId,
      id,
      localeFrom(request.headers['accept-language']),
    );
  }
  @Post('organizations/:organizationId/invitations/:id/revoke')
  @Header('Cache-Control', 'no-store')
  revoke(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.organizations.revoke(request.consoleIdentity.user.id, orgId, id);
  }
  @Post('invitations/:token/accept')
  @Header('Cache-Control', 'no-store')
  accept(@Req() request: ConsoleRequest, @Param('token') token: string) {
    return this.organizations.accept(request.consoleIdentity, token);
  }
}

@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/organization-requests')
export class PlatformOrganizationRequestsController {
  constructor(private readonly organizations: ConsoleOrganizationsService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() request: ConsoleRequest, @Query('applicant') applicant?: string) {
    // `?applicant=<email>`: one account's applications, every one, to judge it.
    return this.organizations.applications(
      request.consoleIdentity.user.id,
      true,
      typeof applicant === 'string' && applicant.trim() ? applicant : undefined,
    );
  }
  @Post(':id/approve')
  @Header('Cache-Control', 'no-store')
  approve(@Req() request: ConsoleRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: ReviewDecisionBodyDto) {
    return this.organizations.decide(request.consoleIdentity.user.id, id, true, body?.reason);
  }
  @Post(':id/reject')
  @Header('Cache-Control', 'no-store')
  reject(@Req() request: ConsoleRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: ReviewDecisionBodyDto) {
    return this.organizations.decide(request.consoleIdentity.user.id, id, false, body?.reason);
  }
}

@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/organizations')
export class PlatformOrganizationOwnersController {
  constructor(private readonly organizations: ConsoleOrganizationsService) {}
  @Post(':organizationId/owner')
  @Header('Cache-Control', 'no-store')
  bootstrap(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body('systemUserId', ParseUUIDPipe) userId: string,
  ) {
    return this.organizations.bootstrapOwner(request.consoleIdentity.user.id, orgId, userId);
  }

  /**
   * Fills in a company's legal name and address from the national business register, for one that
   * applied while the register was down. Its application can't be approved until then.
   */
  @Post(':organizationId/register')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  fillFromRegister(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<{ legalName: string; address: string | null }> {
    return this.organizations.fillFromRegister(request.consoleIdentity.user.id, orgId);
  }
}
