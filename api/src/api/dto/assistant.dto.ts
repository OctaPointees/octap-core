import type {
  AssistantChatInput,
  AssistantChatListQuery,
  AssistantChatTurnsInput,
  AssistantMessageBody,
  AssistantUsageQuery,
} from '@octap/contracts';
import type { Wire } from './console.dto.js';

export type AssistantMessageBodyDto = Wire<AssistantMessageBody>;
export type AssistantUsageQueryDto = Wire<AssistantUsageQuery>;
export type AssistantChatListQueryDto = Wire<AssistantChatListQuery>;
export type AssistantChatInputDto = Wire<AssistantChatInput>;
export type AssistantChatTurnsInputDto = Wire<AssistantChatTurnsInput>;
