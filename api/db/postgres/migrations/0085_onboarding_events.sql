CREATE TYPE "public"."onboarding_event_outcome" AS ENUM('OK', 'REFUSED', 'ERROR');--> statement-breakpoint
CREATE TYPE "public"."onboarding_step" AS ENUM('PHONE_CODE_SENT', 'WIZARD_TYPE', 'WIZARD_DETAILS', 'DETAILS_CHECKED', 'WIZARD_REVIEW', 'VERIFY_OPENED', 'EKYC_STARTED', 'EKYC_CHECKED');--> statement-breakpoint
CREATE TABLE "onboarding_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"organization_id" uuid,
	"step" "onboarding_step" NOT NULL,
	"outcome" "onboarding_event_outcome" DEFAULT 'OK' NOT NULL,
	"detail" text,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "onboarding_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "onboarding_events" ADD CONSTRAINT "onboarding_events_user_id_system_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."system_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_events" ADD CONSTRAINT "onboarding_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "onboarding_events_user_idx" ON "onboarding_events" USING btree ("user_id","step","created_at");--> statement-breakpoint
CREATE INDEX "onboarding_events_step_idx" ON "onboarding_events" USING btree ("step","created_at");