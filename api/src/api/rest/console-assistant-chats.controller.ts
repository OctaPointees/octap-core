import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { AssistantChat, AssistantChatDeleted, AssistantChatPage, AssistantChatSummary } from '@octap/contracts';
import { AssistantChatsService } from '#domain/assistant/assistant-chats.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, type ConsoleRequest } from './console-access.guard.js';
import type {
  AssistantChatInputDto,
  AssistantChatListQueryDto,
  AssistantChatTurnsInputDto,
} from '../dto/assistant.dto.js';

/**
 * The caller's own saved assistant chats in the organization. Any member, for their own chats only.
 * Not behind the assistant's license feature, so chats stay readable without it.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/assistant/chats')
export class ConsoleAssistantChatsController {
  constructor(private readonly chats: AssistantChatsService) {}

  /** Newest first, archived chats included, without their turns. */
  @Get()
  @Header('Cache-Control', 'no-store')
  listChats(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: AssistantChatListQueryDto,
  ): Promise<AssistantChatPage> {
    return this.chats.list(req.consoleIdentity, orgId, query);
  }

  @Get(':chatId')
  @Header('Cache-Control', 'no-store')
  getChat(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('chatId') chatId: string,
  ): Promise<AssistantChat> {
    return this.chats.get(req.consoleIdentity, orgId, chatId);
  }

  /** Saves the chat's details, making the chat when it is new. */
  @Put(':chatId')
  saveChatDetails(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('chatId') chatId: string,
    @Body() body: AssistantChatInputDto,
  ): Promise<AssistantChatSummary> {
    return this.chats.saveDetails(req.consoleIdentity, orgId, chatId, body);
  }

  /** Replaces the chat's turns from `from` on. */
  @Put(':chatId/turns')
  saveChatTurns(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('chatId') chatId: string,
    @Body() body: AssistantChatTurnsInputDto,
  ): Promise<AssistantChatSummary> {
    return this.chats.saveTurns(req.consoleIdentity, orgId, chatId, body);
  }

  @Delete(':chatId')
  @HttpCode(200)
  deleteChat(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('chatId') chatId: string,
  ): Promise<AssistantChatDeleted> {
    return this.chats.remove(req.consoleIdentity, orgId, chatId);
  }
}
