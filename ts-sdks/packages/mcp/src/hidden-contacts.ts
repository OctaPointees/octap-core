import type { McpServer } from '@modelcontextprotocol/server';
import { hideContacts } from './tool-kit.js';
import { WRITE_TOOLS } from './write-tools.js';

interface ToolAnswer {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

/**
 * Hides every customer and staff email and phone number from the answers of the read tools registered
 * on `server` after this call, for every MCP host: the model never sees them. Search still works,
 * since `find_member` matches an email or phone on the server; to see the contact itself, the user
 * opens the member in the console (`consoleLinks`). Unlike a `project`ion, this keeps each tool's
 * output schema: `hideContacts` keeps the value's shape, `[hidden]` in place of a string.
 *
 * Write tools are left as they are: their summaries repeat what the user asked to change, which the
 * user typed themselves and must see to confirm it.
 */
export function withHiddenContacts(server: McpServer): McpServer {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, config: unknown, handler: (...args: unknown[]) => unknown) => {
    if ((WRITE_TOOLS as string[]).includes(name)) return register(name, config, handler);
    return register(name, config, async (...args: unknown[]) => {
      const answer = (await handler(...args)) as ToolAnswer;
      if (!answer || answer.isError || !Array.isArray(answer.content)) return answer;
      const content = answer.content.map((item) => {
        if (item.type !== 'text' || typeof item.text !== 'string') return item;
        try {
          return { ...item, text: JSON.stringify(hideContacts(name, JSON.parse(item.text)), null, 2) };
        } catch {
          return { ...item, text: hideContacts(name, item.text) as string };
        }
      });
      return {
        ...answer,
        content,
        ...(answer.structuredContent !== undefined
          ? { structuredContent: hideContacts(name, answer.structuredContent) }
          : {}),
      };
    });
  }) as unknown as McpServer['registerTool'];
  return server;
}
