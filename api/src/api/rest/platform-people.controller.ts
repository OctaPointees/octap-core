import { Controller, Get, Header, Query, Req, UseGuards } from '@nestjs/common';
import type { PlatformPersonLookup } from '@octap/contracts';
import { MembersService } from '#domain/members/members.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';

/**
 * A System Admin finds one person across OctaP (2026-12-22): a customer account can be a member of
 * several organizations, and support, disputes and fraud need to see which. Exact email or phone
 * number only, read-only; each organization in the answer records the lookup in its audit log.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/people')
export class PlatformPeopleController {
  constructor(private readonly members: MembersService) {}

  /** The people with this exact email or phone number, each with the organizations they belong to. */
  @Get()
  @Header('Cache-Control', 'no-store')
  findPeople(@Req() req: ConsoleRequest, @Query('q') q: unknown): Promise<PlatformPersonLookup> {
    return this.members.platformPeople(req.consoleIdentity.user.id, q);
  }
}
