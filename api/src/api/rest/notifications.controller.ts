import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type {
  Announcement,
  AnnouncementPage,
  NotificationPage,
  NotificationReadMark,
  NotificationSummary,
  OpenItemList,
  PlatformNotificationSummary,
  PlatformOpenItemList,
} from '@octap/contracts';
import { AnnouncementsService } from '#domain/notifications/announcements.service.js';
import { NotificationsService } from '#domain/notifications/notifications.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type {
  AnnouncementListQueryDto,
  CreateAnnouncementBodyDto,
  MarkNotificationsReadBodyDto,
  NotificationListQueryDto,
  PlatformNotificationListQueryDto,
  PlatformOpenItemQueryDto,
} from '../dto/console.dto.js';

/**
 * The organization's notifications (OCT-30), for its active Owner and Business Developers, each
 * seeing what their role can act on. The feed and its unread count come from the organization's
 * events; open items stay until what they wait for is resolved. New ones arrive on the event stream
 * (`…/events`); a client refetches these on what `NOTIFICATION_RULES` says.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/notifications')
export class ConsoleNotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  /** The unread count and open items count, for the bell. */
  @Get('summary')
  @Header('Cache-Control', 'no-store')
  summary(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<NotificationSummary> {
    return this.notifications.consoleSummary(req.consoleIdentity.user.id, organizationId);
  }

  /** What is waiting for the caller's role, oldest first. */
  @Get('open-items')
  @Header('Cache-Control', 'no-store')
  openItems(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<OpenItemList> {
    return this.notifications.consoleOpenItems(req.consoleIdentity.user.id, organizationId);
  }

  /** The feed, newest first; page with `beforeSequence`. */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Query() query: NotificationListQueryDto,
  ): Promise<NotificationPage> {
    return this.notifications.consoleFeed(req.consoleIdentity.user.id, organizationId, query);
  }

  /** Marks the caller's feed read up to `upToSequence`. Open items are not affected. */
  @Post('read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  markRead(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() body: MarkNotificationsReadBodyDto,
  ): Promise<NotificationReadMark> {
    return this.notifications.consoleMarkRead(req.consoleIdentity.user.id, organizationId, body);
  }
}

/**
 * The platform's notifications (OCT-30), for System Admins: what is waiting across organizations
 * (applications, change requests, payment transfers), grouped by organization, and a feed of what
 * went wrong in them. Polled; there is no platform event stream. Reading one organization's feed is
 * recorded in its audit log.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/notifications')
export class PlatformNotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  /** Unread count, open items count, and the organizations with the most open items. */
  @Get('summary')
  @Header('Cache-Control', 'no-store')
  summary(@Req() req: ConsoleRequest): Promise<PlatformNotificationSummary> {
    return this.notifications.platformSummary(req.consoleIdentity.user.id);
  }

  /** What is waiting for a System Admin, by organization; `organizationId` narrows it to one. */
  @Get('open-items')
  @Header('Cache-Control', 'no-store')
  openItems(@Req() req: ConsoleRequest, @Query() query: PlatformOpenItemQueryDto): Promise<PlatformOpenItemList> {
    return this.notifications.platformOpenItems(req.consoleIdentity.user.id, query);
  }

  /** The feed across organizations, newest first, filtered by organization or severity. */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() req: ConsoleRequest, @Query() query: PlatformNotificationListQueryDto): Promise<NotificationPage> {
    return this.notifications.platformFeed(req.consoleIdentity.user.id, query);
  }

  /** Marks the caller's platform feed read up to `upToSequence`. */
  @Post('read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  markRead(@Req() req: ConsoleRequest, @Body() body: MarkNotificationsReadBodyDto): Promise<NotificationReadMark> {
    return this.notifications.platformMarkRead(req.consoleIdentity.user.id, body);
  }
}

/**
 * Platform announcements (OCT-396): a System Admin tells organizations something, such as planned
 * maintenance or new prices. Each target organization's members get it as a `platform.announcement`
 * notification, live and in the feed; it is never a webhook. Sent announcements are never edited or
 * deleted: a correction is a new one.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/announcements')
export class PlatformAnnouncementsController {
  constructor(private readonly announcements: AnnouncementsService) {}

  /** Sends an announcement to some organizations (`organizationIds`) or every active one (`allOrganizations`). */
  @Post()
  @Header('Cache-Control', 'no-store')
  sendAnnouncement(@Req() req: ConsoleRequest, @Body() body: CreateAnnouncementBodyDto): Promise<Announcement> {
    return this.announcements.send(body, req.consoleIdentity.user.id);
  }

  /** What was sent, newest first, with how many organizations each reached. */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query() query: AnnouncementListQueryDto): Promise<AnnouncementPage> {
    return this.announcements.list(query);
  }
}
