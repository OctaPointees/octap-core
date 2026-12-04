import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type {
  MembershipHistoryPage,
  MembershipPreviewDto,
  MembershipProgressDto,
  MembershipSettingsDto,
  MembershipTemplateDto,
} from '@octap/contracts';
import { ConsoleMembershipService, MembershipService } from '#domain/membership/membership.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { RequiresFeature } from '#infra/auth/requires-feature.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import { Scopes } from '#infra/auth/scopes.decorator.js';
import { Tenant } from '#infra/auth/tenant.decorator.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import { ConsoleAccessGuard, type ConsoleRequest } from './console-access.guard.js';
import { LicenseFeatureGuard } from './license-feature.guard.js';
import type {
  MembershipHistoryQueryDto,
  MembershipSettingsBodyDto,
  MyMembershipBodyDto,
  SetMembershipLevelBodyDto,
} from '../dto/membership.dto.js';

/** Membership levels from the console (OCT-408): the Owner changes them, a Business Developer may look. */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId')
export class ConsoleMembershipController {
  constructor(private readonly membership: ConsoleMembershipService) {}

  @Get('membership')
  @Header('Cache-Control', 'no-store')
  membershipSettings(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<MembershipSettingsDto> {
    return this.membership.settings(req.consoleIdentity.user.id, orgId);
  }

  @Get('membership/templates')
  @Header('Cache-Control', 'no-store')
  membershipTemplates(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<MembershipTemplateDto[]> {
    return this.membership.templates(req.consoleIdentity.user.id, orgId);
  }

  /** A plan without levels keeps reading them, but can't change them (402). */
  @Put('membership')
  @RequiresFeature('membership.levels')
  @UseGuards(LicenseFeatureGuard)
  @Header('Cache-Control', 'no-store')
  updateMembership(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: MembershipSettingsBodyDto,
  ): Promise<MembershipSettingsDto> {
    return this.membership.update(req.consoleIdentity.user.id, orgId, body);
  }

  /** What saving these settings would do. Saves nothing. */
  @Post('membership/preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  previewMembership(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: MembershipSettingsBodyDto,
  ): Promise<MembershipPreviewDto> {
    return this.membership.preview(req.consoleIdentity.user.id, orgId, body);
  }

  @Get('members/:memberId/level')
  @Header('Cache-Control', 'no-store')
  memberLevel(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ): Promise<MembershipProgressDto> {
    return this.membership.progress(req.consoleIdentity.user.id, orgId, memberId);
  }

  @Get('members/:memberId/level/history')
  @Header('Cache-Control', 'no-store')
  memberLevelHistory(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Query() query: MembershipHistoryQueryDto,
  ): Promise<MembershipHistoryPage> {
    return this.membership.history(req.consoleIdentity.user.id, orgId, memberId, query);
  }

  /** Sets or clears the level by hand: the rules leave it alone until the manual choice is removed. */
  @Put('members/:memberId/level')
  @RequiresFeature('membership.levels')
  @UseGuards(LicenseFeatureGuard)
  @Header('Cache-Control', 'no-store')
  setMemberLevel(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Body() body: SetMembershipLevelBodyDto,
  ): Promise<MembershipProgressDto> {
    return this.membership.setLevel(req.consoleIdentity.user.id, orgId, memberId, body);
  }

  /** Removes the manual choice: the customer keeps the level until the rules move them. */
  @Delete('members/:memberId/level/manual')
  @RequiresFeature('membership.levels')
  @UseGuards(LicenseFeatureGuard)
  @Header('Cache-Control', 'no-store')
  removeManualLevel(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ): Promise<MembershipProgressDto> {
    return this.membership.removeManual(req.consoleIdentity.user.id, orgId, memberId);
  }
}

/** Membership levels with a merchant API key (OCT-408). */
@Controller('v1/membership')
export class MembershipController {
  constructor(private readonly membership: MembershipService) {}

  @Get()
  @Scopes('read')
  settings(@Tenant() tenant: TenantContext): Promise<MembershipSettingsDto> {
    return this.membership.settings(tenant.organizationId);
  }

  @Get('members/:memberId')
  @Scopes('read')
  progress(
    @Tenant() tenant: TenantContext,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ): Promise<MembershipProgressDto> {
    return this.membership.progress(tenant.organizationId, memberId);
  }

  @Put('members/:memberId/level')
  @Scopes('write')
  @RequiresFeature('membership.levels')
  @UseGuards(LicenseFeatureGuard)
  setLevel(
    @Tenant() tenant: TenantContext,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Body() body: SetMembershipLevelBodyDto,
  ): Promise<MembershipProgressDto> {
    return this.membership.setLevel(tenant.organizationId, memberId, body);
  }
}

/**
 * A customer's own level, read by their browser. `@Public()`: it holds no merchant API key, and the
 * customer token is the proof of who asks. A POST, so the token stays out of the URL. Limited per client IP.
 */
@Public()
@UseGuards(PublicRateLimitGuard)
@Controller('v1/membership/me')
export class MyMembershipController {
  constructor(private readonly membership: MembershipService) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  myMembership(@Body() body: MyMembershipBodyDto): Promise<MembershipProgressDto> {
    return this.membership.mine(body);
  }
}
