import { Module } from '@nestjs/common';
import { CacheModule } from '#infra/cache/cache.module.js';
import { OpenAiModule } from '#infra/clients/openai/openai.module.js';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { McpAuthModule } from '../mcp-auth/mcp-auth.module.js';
import { AssistantChatsService } from './assistant-chats.service.js';
import { AssistantUsageService } from './assistant-usage.service.js';
import { AssistantService } from './assistant.service.js';

@Module({
  imports: [CacheModule, OpenAiModule, McpAuthModule, PostgresModule],
  providers: [AssistantService, AssistantUsageService, AssistantChatsService],
  exports: [AssistantService, AssistantUsageService, AssistantChatsService],
})
export class AssistantModule {}
