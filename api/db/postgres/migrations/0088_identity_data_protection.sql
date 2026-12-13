CREATE TYPE "public"."identity_consent_purpose" AS ENUM('BIOMETRIC_CHECK', 'REVIEW_PHOTOS', 'CERTIFICATE');--> statement-breakpoint
CREATE TYPE "public"."identity_data_alert_kind" AS ENUM('MANY_READS', 'READ_OUTSIDE_REVIEW');--> statement-breakpoint
CREATE TABLE "identity_consents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"purpose" "identity_consent_purpose" NOT NULL,
	"granted" boolean NOT NULL,
	"version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "identity_consents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "identity_data_alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "identity_data_alert_kind" NOT NULL,
	"organization_id" uuid,
	"actor_id" uuid,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by_id" uuid,
	"resolution" text
);
--> statement-breakpoint
ALTER TABLE "identity_data_alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ALTER COLUMN "file_encrypted" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_verification_evidence" ALTER COLUMN "encrypted" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ADD COLUMN "file_key" text;--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ADD COLUMN "file_deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_verification_evidence" ADD COLUMN "object_key" text;--> statement-breakpoint
ALTER TABLE "identity_consents" ADD CONSTRAINT "identity_consents_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_data_alerts" ADD CONSTRAINT "identity_data_alerts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "identity_consents_subject_idx" ON "identity_consents" USING btree ("organization_id","user_id","purpose","created_at");--> statement-breakpoint
CREATE INDEX "identity_data_alerts_open_idx" ON "identity_data_alerts" USING btree ("resolved_at","created_at");