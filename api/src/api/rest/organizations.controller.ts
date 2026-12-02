import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
  NotFoundException,
} from '@nestjs/common';
import type { OrganizationSlugCheck, ResolvedOrganization } from '@octap/contracts';
import { OrganizationSlugsService } from '#domain/organizations/organization-slugs.service.js';
import { OrganizationsService } from '#domain/organizations/organizations.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type {
  OrganizationSlugCheckQueryDto,
  PlatformOrganizationBodyDto,
  PlatformOrganizationListQueryDto,
} from '../dto/console.dto.js';
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform')
export class PlatformOrganizationsController {
  constructor(private readonly organizations: OrganizationsService) {}
  @Get('organizations')
  @Header('Cache-Control', 'no-store')
  list(@Req() req: ConsoleRequest, @Query() query: PlatformOrganizationListQueryDto) {
    return this.organizations.list(req.consoleIdentity.user.id, query);
  }
  @Get('organizations/:id')
  @Header('Cache-Control', 'no-store')
  detail(@Req() req: ConsoleRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.organizations.detail(req.consoleIdentity.user.id, id);
  }
  @Post('organizations')
  @Header('Cache-Control', 'no-store')
  create(@Req() req: ConsoleRequest, @Body() input: PlatformOrganizationBodyDto) {
    return this.organizations.create(req.consoleIdentity.user.id, input);
  }
  @Get('owner-candidates')
  @Header('Cache-Control', 'no-store')
  owners(@Req() req: ConsoleRequest, @Query('q') query?: string) {
    return this.organizations.owners(req.consoleIdentity.user.id, query);
  }
}
@Public()
@Controller('v1/organizations')
export class OrganizationResolutionController {
  constructor(private readonly slugs: OrganizationSlugsService) {}
  /**
   * The active organization a slug names, normalized first (OCT-367). A slug the organization was
   * renamed away from in the last 90 days answers too, with `redirectTo`: its current slug.
   */
  @Get('resolve/:slug')
  @Header('Cache-Control', 'no-store')
  async resolve(@Param('slug') slug: string): Promise<ResolvedOrganization> {
    if (process.env.ORG_SLUG_ENTRY_ENABLED !== 'true') throw new NotFoundException();
    const organization = await this.slugs.resolve(slug);
    if (!organization) throw new NotFoundException('Active organization not found');
    return organization;
  }
}

/**
 * Whether a slug is free, and slugs to suggest from a business name (OCT-367), for anyone signed in
 * to the console: someone applying for an organization, or an Owner choosing a new slug.
 * Rate-limited per user.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organization-slugs')
export class ConsoleOrganizationSlugsController {
  constructor(private readonly slugs: OrganizationSlugsService) {}
  @Get('check')
  @Header('Cache-Control', 'no-store')
  checkSlug(@Req() req: ConsoleRequest, @Query() query: OrganizationSlugCheckQueryDto): Promise<OrganizationSlugCheck> {
    return this.slugs.check(req.consoleIdentity.user.id, query);
  }
}
