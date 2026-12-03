import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { promptsForPersona, toolsForPersona } from '../src/personas.js';
import { createServer, type CoreClientLike } from '../src/server.js';

async function connect(reads: Record<string, unknown>, persona = 'BUSINESS_OWNER') {
  const client = {
    getBalance: vi.fn(),
    listTransactions: vi.fn(),
    listMemberVouchers: vi.fn(),
    ...reads,
  } as unknown as CoreClientLike;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ client, tools: toolsForPersona(persona), prompts: promptsForPersona(persona) });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}
const text = (prompt: { messages: Array<{ content: unknown }> }) => JSON.stringify(prompt.messages[0].content);

describe('report prompts', () => {
  it('writes the weekly report from insights, campaigns and vouchers, never from transactions', async () => {
    const mcp = await connect({
      getProgramInsights: vi.fn(),
      getCampaignPerformance: vi.fn(),
      getVoucherPerformance: vi.fn(),
    });
    const weekly = text(await mcp.getPrompt({ name: 'weekly_report', arguments: {} }));
    expect(weekly).toContain('get_program_insights');
    expect(weekly).toContain('get_campaign_performance');
    expect(weekly).toContain('Do not list individual transactions');
  });

  it('suggests a win-back campaign without creating one', async () => {
    const mcp = await connect({ getProgramInsights: vi.fn(), getMemberSegments: vi.fn() });
    const winBack = text(await mcp.getPrompt({ name: 'win_back_members', arguments: {} }));
    expect(winBack).toContain('get_member_segments');
    expect(winBack).toContain('do not create anything unless I ask');
  });

  it('leaves them out when their tools are not there, and keeps win-back from a Developer', async () => {
    const bare = await connect({});
    expect((await bare.listPrompts()).prompts.map((prompt) => prompt.name)).not.toContain('weekly_report');
    const developer = await connect({ getProgramInsights: vi.fn(), getMemberSegments: vi.fn() }, 'BUSINESS_DEVELOPER');
    const names = (await developer.listPrompts()).prompts.map((prompt) => prompt.name);
    expect(names).toContain('weekly_report');
    expect(names).not.toContain('win_back_members');
  });

  it('points the member summary and the program summary at the one-call tools', async () => {
    const mcp = await connect({
      getMemberActivity: vi.fn(),
      getProgramInsights: vi.fn(),
      getProgramAnalytics: vi.fn(),
    });
    const member = text(
      await mcp.getPrompt({
        name: 'summarize_member',
        arguments: { memberId: '11111111-1111-4111-8111-111111111111' },
      }),
    );
    expect(member).toContain('get_member_summary');
    const program = text(await mcp.getPrompt({ name: 'program_summary', arguments: {} }));
    expect(program).toContain('get_program_insights');
  });
});
