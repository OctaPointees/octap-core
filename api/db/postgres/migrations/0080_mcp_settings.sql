ALTER TABLE "organizations" ADD COLUMN "mcp_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "mcp_writes_enabled" boolean DEFAULT true NOT NULL;