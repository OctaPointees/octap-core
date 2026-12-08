ALTER TYPE "public"."change_request_type" ADD VALUE 'UPDATE_POINT_VALUE';--> statement-breakpoint
ALTER TYPE "public"."change_request_type" ADD VALUE 'UPDATE_POINT_EXPIRY';--> statement-breakpoint
ALTER TYPE "public"."change_request_type" ADD VALUE 'UPDATE_NOTICE_PERIOD';--> statement-breakpoint
CREATE TABLE "program_rule_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"change" text NOT NULL,
	"earn_bps" integer,
	"point_value_vnd" integer,
	"expiry_ms" bigint,
	"notice_days" integer,
	"favourable" boolean NOT NULL,
	"announced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"change_request_id" uuid,
	"applied_at" timestamp with time zone,
	CONSTRAINT "program_rule_changes_status" CHECK ("program_rule_changes"."status" in ('SCHEDULED', 'APPLYING', 'APPLIED', 'CANCELLED', 'FAILED')),
	CONSTRAINT "program_rule_changes_change" CHECK ("program_rule_changes"."change" in ('SET_UP', 'EARN_RATE', 'POINT_EXPIRY', 'POINT_VALUE', 'NOTICE_PERIOD'))
);
--> statement-breakpoint
ALTER TABLE "program_rule_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "notice_days" integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE "program_rule_changes" ADD CONSTRAINT "program_rule_changes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "program_rule_changes_org_version_idx" ON "program_rule_changes" USING btree ("organization_id","version");--> statement-breakpoint
CREATE INDEX "program_rule_changes_due_idx" ON "program_rule_changes" USING btree ("status","effective_at");--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_notice_days_range" CHECK ("programs"."notice_days" between 30 and 90);--> statement-breakpoint
CREATE POLICY "tenant_can_view_own_program_rule_changes" ON "program_rule_changes" AS PERMISSIVE FOR SELECT TO "authenticated" USING ("program_rule_changes"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
INSERT INTO "program_rule_changes" ("organization_id", "version", "change", "earn_bps", "point_value_vnd", "expiry_ms", "notice_days", "favourable", "announced_at", "effective_at", "status", "applied_at")
SELECT "organization_id", 1, 'SET_UP', "earn_bps", "point_value_vnd", "expiry_ms", "notice_days", true, "created_at", "created_at", 'APPLIED', "created_at"
FROM "programs" WHERE "status" = 'ACTIVE';
