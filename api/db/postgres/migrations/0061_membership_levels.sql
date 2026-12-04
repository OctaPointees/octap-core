CREATE TYPE "public"."membership_change_cause" AS ENUM('MOVED_UP', 'MOVED_DOWN', 'SET_BY_OWNER', 'SET_BY_SERVER', 'MANUAL_REMOVED', 'LEVEL_REMOVED');--> statement-breakpoint
CREATE TYPE "public"."membership_downgrade" AS ENUM('NEVER', 'YEARLY');--> statement-breakpoint
CREATE TYPE "public"."membership_level_source" AS ENUM('AUTOMATIC', 'MANUAL', 'OWN_CODE');--> statement-breakpoint
CREATE TYPE "public"."membership_mode" AS ENUM('OFF', 'OCTAP', 'OWN_CODE');--> statement-breakpoint
CREATE TYPE "public"."membership_rule" AS ENUM('POINTS_EARNED', 'MONEY_SPENT', 'PURCHASE_COUNT', 'MANUAL');--> statement-breakpoint
CREATE TABLE "membership_customer_levels" (
	"member_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"level_id" uuid,
	"source" "membership_level_source" DEFAULT 'AUTOMATIC' NOT NULL,
	"reached_at" timestamp with time zone,
	"check_requested_at" timestamp with time zone,
	"reversed_transaction_id" uuid,
	"next_down_check_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "membership_customer_levels" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "membership_level_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"from_level_id" uuid,
	"from_level_name" text,
	"to_level_id" uuid,
	"to_level_name" text,
	"cause" "membership_change_cause" NOT NULL,
	"actor_type" "audit_actor_type" NOT NULL,
	"actor_id" uuid,
	"reason" text,
	"rule" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_level_changes_actor" CHECK (("membership_level_changes"."actor_type" = 'SYSTEM') = ("membership_level_changes"."actor_id" is null))
);
--> statement-breakpoint
ALTER TABLE "membership_level_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "membership_levels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"target" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_levels_target" CHECK ("membership_levels"."target" is null or "membership_levels"."target" >= 0)
);
--> statement-breakpoint
ALTER TABLE "membership_levels" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "membership_settings" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"mode" "membership_mode" DEFAULT 'OFF' NOT NULL,
	"rule" "membership_rule",
	"downgrade" "membership_downgrade" DEFAULT 'NEVER' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_settings_octap_rule" CHECK ("membership_settings"."mode" <> 'OCTAP' or "membership_settings"."rule" is not null)
);
--> statement-breakpoint
ALTER TABLE "membership_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_end_users" ALTER COLUMN "tier" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "organization_end_users" ALTER COLUMN "tier" DROP NOT NULL;--> statement-breakpoint
-- Nobody chose BRONZE: it was a default (OCT-408). The empty column goes in a later release.
UPDATE "organization_end_users" SET "tier" = NULL;--> statement-breakpoint
-- The unique keys first: the composite foreign keys below need them.
CREATE UNIQUE INDEX "membership_levels_org_id_idx" ON "membership_levels" USING btree ("organization_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "org_end_user_org_id_idx" ON "organization_end_users" USING btree ("organization_id","id");--> statement-breakpoint
ALTER TABLE "membership_customer_levels" ADD CONSTRAINT "membership_customer_levels_member_fk" FOREIGN KEY ("organization_id","member_id") REFERENCES "public"."organization_end_users"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_customer_levels" ADD CONSTRAINT "membership_customer_levels_level_fk" FOREIGN KEY ("organization_id","level_id") REFERENCES "public"."membership_levels"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_level_changes" ADD CONSTRAINT "membership_level_changes_member_fk" FOREIGN KEY ("organization_id","member_id") REFERENCES "public"."organization_end_users"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_levels" ADD CONSTRAINT "membership_levels_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_settings" ADD CONSTRAINT "membership_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "membership_customer_levels_level_idx" ON "membership_customer_levels" USING btree ("organization_id","level_id");--> statement-breakpoint
CREATE INDEX "membership_customer_levels_check_idx" ON "membership_customer_levels" USING btree ("organization_id","check_requested_at") WHERE "membership_customer_levels"."check_requested_at" is not null;--> statement-breakpoint
CREATE INDEX "membership_customer_levels_down_idx" ON "membership_customer_levels" USING btree ("organization_id","next_down_check_at") WHERE "membership_customer_levels"."next_down_check_at" is not null;--> statement-breakpoint
CREATE INDEX "membership_level_changes_member_idx" ON "membership_level_changes" USING btree ("organization_id","member_id","created_at","id");--> statement-breakpoint
CREATE POLICY "tenant_manage_membership_customer_levels" ON "membership_customer_levels" AS PERMISSIVE FOR ALL TO "authenticated" USING ("membership_customer_levels"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE POLICY "tenant_read_membership_level_changes" ON "membership_level_changes" AS PERMISSIVE FOR SELECT TO "authenticated" USING ("membership_level_changes"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE POLICY "tenant_insert_membership_level_changes" ON "membership_level_changes" AS PERMISSIVE FOR INSERT TO "authenticated" WITH CHECK ("membership_level_changes"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE POLICY "tenant_manage_membership_levels" ON "membership_levels" AS PERMISSIVE FOR ALL TO "authenticated" USING ("membership_levels"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE POLICY "tenant_manage_membership_settings" ON "membership_settings" AS PERMISSIVE FOR ALL TO "authenticated" USING ("membership_settings"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
-- Membership levels are a license feature (OCT-408): Trial, Growth and Enterprise, not Starter. A license
-- and an order keep a copy of the plan's features, so they get it too, or existing customers would lose it.
UPDATE "license_plans" SET "entitlements" = jsonb_set("entitlements", '{features}', ("entitlements"->'features') || '["membership.levels"]'::jsonb)
  WHERE "tier" IN ('TRIAL', 'GROWTH', 'ENTERPRISE') AND NOT ("entitlements"->'features') ? 'membership.levels';--> statement-breakpoint
UPDATE "licenses" SET "entitlements" = jsonb_set("entitlements", '{features}', ("entitlements"->'features') || '["membership.levels"]'::jsonb)
  WHERE "tier" IN ('TRIAL', 'GROWTH', 'ENTERPRISE') AND NOT ("entitlements"->'features') ? 'membership.levels';--> statement-breakpoint
UPDATE "license_orders" SET "entitlements" = jsonb_set("entitlements", '{features}', ("entitlements"->'features') || '["membership.levels"]'::jsonb)
  WHERE "tier" IN ('TRIAL', 'GROWTH', 'ENTERPRISE') AND NOT ("entitlements"->'features') ? 'membership.levels';
