import type { McpServer } from '@modelcontextprotocol/server';
import type { ConsoleReads } from './console-tools.js';
import { runToolCall } from './tool-kit.js';

/**
 * Reference data a host can attach to the conversation (MCP resources), instead of the model calling
 * a tool for it every time: the organization, its loyalty program, and the voucher refund policy.
 *
 * Each read is a named call (\`resource_<name>\`), so Core records it in the tool-call trail like any
 * tool (OCT-296), and each is offered only when the persona already has the matching read tool. The
 * content is whitelisted fields only, as the tools return.
 */
export const RESOURCES = [
  {
    name: 'organization',
    uri: 'octap://organization',
    tool: 'get_organization',
    title: 'The organization',
    description: 'Name, slug, status, time zone, currency and whether vouchers need approval.',
    read: async (core: Partial<ConsoleReads>) => {
      const value = await core.getOrganization!();
      return {
        id: value.id,
        name: value.name,
        slug: value.slug,
        status: value.status ?? null,
        timeZone: value.timeZone ?? null,
        currency: value.currency ?? null,
        voucherApprovalRequired: value.voucherApprovalRequired ?? null,
      };
    },
  },
  {
    name: 'program',
    uri: 'octap://program',
    tool: 'get_program',
    title: 'The loyalty program',
    description: 'Earn rate (basis points), how long points last, and the on-chain policy version.',
    read: async (core: Partial<ConsoleReads>) => {
      const value = await core.consoleProgram!();
      return {
        status: value.status,
        earnBps: value.earnBps,
        expiryMs: value.expiryMs,
        policyStatus: value.policyStatus,
        policyVersion: value.policy?.version ?? null,
      };
    },
  },
  {
    name: 'refund-policy',
    uri: 'octap://refund-policy',
    tool: 'get_refund_policy',
    title: 'The voucher refund policy',
    description: 'Which vouchers can be refunded (unused, expired, redeemed), within how many days, and restocking.',
    read: async (core: Partial<ConsoleReads>) => {
      const value = await core.getRefundPolicy!();
      return {
        version: value.version,
        allowUnused: value.allowUnused,
        allowExpired: value.allowExpired,
        allowRedeemed: value.allowRedeemed,
        restockUnused: value.restockUnused,
        refundWindowDays: value.refundWindowDays,
      };
    },
  },
] as const;

const READ_OF = {
  get_organization: 'getOrganization',
  get_program: 'consoleProgram',
  get_refund_policy: 'getRefundPolicy',
} as const;

export function registerResources(server: McpServer, core: Partial<ConsoleReads>, tools: ReadonlySet<string>) {
  for (const resource of RESOURCES) {
    if (!tools.has(resource.tool) || typeof core[READ_OF[resource.tool]] !== 'function') continue;
    server.registerResource(
      resource.name,
      resource.uri,
      { title: resource.title, description: resource.description, mimeType: 'application/json' },
      async (uri) =>
        runToolCall(`resource_${resource.name.replace(/-/g, '_')}`, async () => ({
          contents: [
            { uri: uri.href, mimeType: 'application/json', text: JSON.stringify(await resource.read(core), null, 2) },
          ],
        })),
    );
  }
}
