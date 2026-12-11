ALTER TABLE "organization_memberships" ADD COLUMN "mcp_access" text DEFAULT 'ALLOWED' NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "mcp_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "mcp_writes_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD CONSTRAINT "membership_mcp_access" CHECK ("organization_memberships"."mcp_access" in ('ALLOWED', 'READ_ONLY', 'BLOCKED'));