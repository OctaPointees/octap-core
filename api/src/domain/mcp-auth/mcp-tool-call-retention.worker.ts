import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { MCP_TOOL_CALL_RETENTION_DAYS } from '@octap/contracts';
import { McpToolCallsRepository } from '#infra/db/repositories/mcp-tool-calls.repository.js';

const SWEEP_INTERVAL_MS = Number(process.env.MCP_TOOL_CALL_RETENTION_SWEEP_INTERVAL_MS ?? 86_400_000);
const BATCH_SIZE = 5000;

/**
 * Trims `mcp_tool_calls` (OCT-296): once a day, deletes calls older than
 * `MCP_TOOL_CALL_RETENTION_DAYS`, in batches, so one sweep never holds a long lock.
 */
@Injectable()
export class McpToolCallRetentionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(McpToolCallRetentionWorker.name);
  private timer?: NodeJS.Timeout;
  private sweeping = false;

  constructor(private readonly calls: McpToolCallsRepository) {}

  onModuleInit(): void {
    // Once at start too: a worker redeployed more often than daily would otherwise never sweep.
    void this.sweepOnce();
    this.timer = setInterval(() => void this.sweepOnce(), SWEEP_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One sweep; returns how many rows it deleted. Public for tests; the interval calls it. */
  async sweepOnce(now = new Date()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    const before = new Date(now.getTime() - MCP_TOOL_CALL_RETENTION_DAYS * 86_400_000);
    let total = 0;
    try {
      for (;;) {
        const deleted = await this.calls.deleteExpired(before, BATCH_SIZE);
        total += deleted;
        if (deleted < BATCH_SIZE) break;
      }
      if (total > 0) this.logger.log(`deleted ${total} MCP tool calls recorded before ${before.toISOString()}`);
    } catch (error: unknown) {
      this.logger.error(`sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.sweeping = false;
    }
    return total;
  }
}
