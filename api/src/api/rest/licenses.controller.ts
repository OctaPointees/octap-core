import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  LICENSE_TIERS,
  PLATFORM_LICENSE_STATES,
  type LicenseOrderDto,
  type LicensePlanDto,
  type LicenseTier,
  type OrganizationLicenseDto,
  type OrganizationLicenseHistoryDto,
  type PlatformLicensePage,
  type PlatformLicenseState,
  type PublicLicensePlanDto,
} from '@octap/contracts';
import { LicenseService } from '#domain/licensing/license.service.js';
import { LicenseOrderService } from '#domain/licensing/license-order.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { Scopes } from '#infra/auth/scopes.decorator.js';
import { Tenant } from '#infra/auth/tenant.decorator.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type {
  CreateLicenseOrderBodyDto,
  CreateLicensePlanBodyDto,
  PlatformLicenseListQueryDto,
  PlatformLicenseOrderQueryDto,
  RenewLicenseBodyDto,
  UpdateLicensePlanBodyDto,
} from '../dto/licensing.dto.js';

/** The organization's license and usage, for its Owner and Business Developers (OCT-329). */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/license')
export class ConsoleLicenseController {
  constructor(private readonly licenses: LicenseService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  read(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<OrganizationLicenseDto> {
    return this.licenses.readAsMember(req.consoleIdentity.user.id, organizationId);
  }
}

/** The plans an Owner can buy: active and purchasable. Any signed-in console user may read them. */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/license-plans')
export class ConsoleLicensePlansController {
  constructor(private readonly licenses: LicenseService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  list(): Promise<LicensePlanDto[]> {
    return this.licenses.listOffered();
  }
}

/**
 * The plans, for anyone (the octap.biz/plans page): every active plan with what it includes and the
 * price the console shows. No sign-in; a browser or CDN may keep it for 5 minutes.
 */
@Public()
@Controller('v1/license-plans')
export class PublicLicensePlansController {
  constructor(private readonly licenses: LicenseService) {}
  @Get()
  @Header('Cache-Control', 'public, max-age=300')
  list(): Promise<PublicLicensePlanDto[]> {
    return this.licenses.listPublic();
  }
}

/** The organization's license and usage, for its own server with a `read` key. */
@Controller('v1/license')
export class LicenseController {
  constructor(private readonly licenses: LicenseService) {}
  @Get()
  @Scopes('read')
  read(@Tenant() tenant: TenantContext): Promise<OrganizationLicenseDto> {
    return this.licenses.read(tenant.organizationId);
  }
}

/** The plan catalogue, managed by the System Admin. Plans are never deleted, only made inactive. */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/license-plans')
export class PlatformLicensePlansController {
  constructor(private readonly licenses: LicenseService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  list(): Promise<LicensePlanDto[]> {
    return this.licenses.listAll();
  }
  @Post()
  @Header('Cache-Control', 'no-store')
  create(@Body() body: CreateLicensePlanBodyDto): Promise<LicensePlanDto> {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Body must be an object');
    for (const field of ['tier', 'name', 'monthlyPriceVnd', 'entitlements'] as const)
      if (body[field] === undefined) throw new BadRequestException(`${field} is required`);
    return this.licenses.createPlan(body);
  }
  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateLicensePlanBodyDto): Promise<LicensePlanDto> {
    return this.licenses.updatePlan(id, body);
  }
}

const LIST_QUERY_KEYS = ['state', 'tier', 'expiresWithinDays', 'minUsagePercent', 'sort', 'limit', 'offset'];

/** A whole number from `min` to `max` in the query, or `fallback` when it is absent. */
function wholeQuery(raw: unknown, name: string, min: number, max: number, fallback?: number): number | undefined {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (typeof raw !== 'string' || raw.trim() === '' || !Number.isInteger(value) || value < min || value > max)
    throw new BadRequestException(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

/** Every organization's license and how close it is to its limits, for the System Admin (OCT-346). */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/licenses')
export class PlatformLicensesController {
  constructor(private readonly licenses: LicenseService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query() query: PlatformLicenseListQueryDto): Promise<PlatformLicensePage> {
    const raw = query as Record<string, unknown>;
    const unknown = Object.keys(raw).filter((key) => !LIST_QUERY_KEYS.includes(key));
    if (unknown.length) throw new BadRequestException(`Unknown query parameter: ${unknown.join(', ')}`);
    if (raw.state !== undefined && !PLATFORM_LICENSE_STATES.includes(raw.state as PlatformLicenseState))
      throw new BadRequestException(`state must be one of ${PLATFORM_LICENSE_STATES.join(', ')}`);
    if (raw.tier !== undefined && !LICENSE_TIERS.includes(raw.tier as LicenseTier))
      throw new BadRequestException(`tier must be one of ${LICENSE_TIERS.join(', ')}`);
    const sort = (raw.sort ?? 'daysLeft') as string;
    if (sort !== 'daysLeft' && sort !== 'usage') throw new BadRequestException('sort must be daysLeft or usage');
    return this.licenses.listForPlatform({
      state: raw.state as PlatformLicenseState | undefined,
      tier: raw.tier as LicenseTier | undefined,
      expiresWithinDays: wholeQuery(raw.expiresWithinDays, 'expiresWithinDays', 0, 3650),
      minUsagePercent: wholeQuery(raw.minUsagePercent, 'minUsagePercent', 0, 110),
      sort: sort as 'daysLeft' | 'usage',
      limit: wholeQuery(raw.limit, 'limit', 1, 100, 50)!,
      offset: wholeQuery(raw.offset, 'offset', 0, 1_000_000, 0)!,
    });
  }
}

/** Any organization's license and usage, for the System Admin. */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/organizations/:organizationId/license')
export class PlatformOrganizationLicenseController {
  constructor(private readonly licenses: LicenseService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  read(@Param('organizationId', ParseUUIDPipe) organizationId: string): Promise<OrganizationLicenseDto> {
    return this.licenses.readForPlatform(organizationId);
  }
  /** Every license it had, and each license month's transactions (OCT-346). Audited. */
  @Get('history')
  @Header('Cache-Control', 'no-store')
  history(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<OrganizationLicenseHistoryDto> {
    return this.licenses.historyForPlatform(req.consoleIdentity.user.id, organizationId);
  }
  /** Renews or upgrades by hand: `months` of `planId`, after the latest license (part 3). */
  @Post()
  @Header('Cache-Control', 'no-store')
  renew(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() body: RenewLicenseBodyDto,
  ): Promise<OrganizationLicenseDto> {
    return this.licenses.renew(organizationId, body);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * License orders still waiting for payment, for the System Admin: the list to pick from when paying
 * an order with a bank transfer whose code matched none. Expired ones are included: a late
 * transfer can still pay one. Newest first, at most 200.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/license-orders')
export class PlatformLicenseOrdersController {
  constructor(private readonly orders: LicenseOrderService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  listPending(@Req() req: ConsoleRequest, @Query() query: PlatformLicenseOrderQueryDto): Promise<LicenseOrderDto[]> {
    const raw = query as Record<string, unknown>;
    const unknown = Object.keys(raw).filter((key) => key !== 'organizationId');
    if (unknown.length) throw new BadRequestException(`Unknown query parameter: ${unknown.join(', ')}`);
    const organizationId = raw.organizationId;
    if (organizationId !== undefined && (typeof organizationId !== 'string' || !UUID.test(organizationId)))
      throw new BadRequestException('organizationId must be an organization id');
    return this.orders.listPendingForPlatform(req.consoleIdentity.user.id, organizationId as string | undefined);
  }
}

/**
 * The Owner's orders to buy or renew the license (OCT-330). The body names a plan and a term only:
 * the amount is always the plan's, so any other field (an `amount` included) is refused.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/license/orders')
export class ConsoleLicenseOrdersController {
  constructor(private readonly orders: LicenseOrderService) {}
  @Post()
  @Header('Cache-Control', 'no-store')
  place(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() body: CreateLicenseOrderBodyDto,
  ): Promise<LicenseOrderDto> {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Body must be an object');
    const unknown = Object.keys(body).filter((key) => key !== 'planId' && key !== 'termMonths');
    if (unknown.length) throw new BadRequestException(`Unknown field: ${unknown.join(', ')}`);
    if (typeof body.planId !== 'string' || !UUID.test(body.planId))
      throw new BadRequestException('planId must be a license plan id');
    if (typeof body.termMonths !== 'number' || !Number.isInteger(body.termMonths) || body.termMonths < 1)
      throw new BadRequestException('termMonths must be a whole number of months');
    return this.orders.place(req.consoleIdentity.user.id, organizationId, body.planId, body.termMonths);
  }
  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<LicenseOrderDto[]> {
    return this.orders.list(req.consoleIdentity.user.id, organizationId);
  }
  @Get(':orderId')
  @Header('Cache-Control', 'no-store')
  get(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
  ): Promise<LicenseOrderDto> {
    return this.orders.get(req.consoleIdentity.user.id, organizationId, orderId);
  }
  @Post(':orderId/cancel')
  @Header('Cache-Control', 'no-store')
  cancel(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
  ): Promise<LicenseOrderDto> {
    return this.orders.cancel(req.consoleIdentity.user.id, organizationId, orderId);
  }
}
