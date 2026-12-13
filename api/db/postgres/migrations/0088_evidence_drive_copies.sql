CREATE TYPE "public"."evidence_drive_state" AS ENUM('CONNECTED', 'BROKEN');--> statement-breakpoint
CREATE TABLE "evidence_drive_connections" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"state" "evidence_drive_state" DEFAULT 'CONNECTED' NOT NULL,
	"account_email" text NOT NULL,
	"refresh_token_ciphertext" text NOT NULL,
	"root_folder_id" text NOT NULL,
	"history_file_id" text,
	"connected_by_user_id" uuid NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"problem" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "evidence_drive_connections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "evidence_periods" ADD COLUMN "drive_folder_id" text;--> statement-breakpoint
ALTER TABLE "evidence_periods" ADD COLUMN "drive_saved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "evidence_periods" ADD COLUMN "check_matches" boolean;--> statement-breakpoint
ALTER TABLE "evidence_periods" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "evidence_drive_connections" ADD CONSTRAINT "evidence_drive_connections_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_drive_connections" ADD CONSTRAINT "evidence_drive_connections_connected_by_user_id_system_users_id_fk" FOREIGN KEY ("connected_by_user_id") REFERENCES "public"."system_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "evidence_periods_check_idx" ON "evidence_periods" USING btree ("checked_at") WHERE "evidence_periods"."status" = 'SEALED';--> statement-breakpoint
CREATE POLICY "tenant_read_evidence_drive_connections" ON "evidence_drive_connections" AS PERMISSIVE FOR SELECT TO "authenticated" USING ("evidence_drive_connections"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));