CREATE TYPE "public"."identity_consent_purpose" AS ENUM('BIOMETRIC_CHECK', 'REVIEW_PHOTOS', 'CERTIFICATE');--> statement-breakpoint
CREATE TYPE "public"."identity_data_alert_kind" AS ENUM('MANY_READS', 'READ_OUTSIDE_REVIEW');--> statement-breakpoint
CREATE TYPE "public"."organization_verification_status" AS ENUM('NOT_VERIFIED', 'IN_REVIEW', 'VERIFIED', 'REJECTED');--> statement-breakpoint
CREATE TYPE "public"."registration_certificate_status" AS ENUM('PENDING', 'ACCEPTED', 'REJECTED', 'REPLACED');--> statement-breakpoint
CREATE TYPE "public"."verification_outcome" AS ENUM('PASSED', 'REVIEW', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."onboarding_event_outcome" AS ENUM('OK', 'REFUSED', 'ERROR');--> statement-breakpoint
CREATE TYPE "public"."onboarding_step" AS ENUM('PHONE_CODE_SENT', 'WIZARD_TYPE', 'WIZARD_DETAILS', 'DETAILS_CHECKED', 'WIZARD_REVIEW', 'VERIFY_OPENED', 'EKYC_STARTED', 'EKYC_CHECKED');--> statement-breakpoint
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
	"resolution" text,
	"emailed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "identity_data_alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "organization_registration_certificates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"tax_id" text NOT NULL,
	"representative_name" text NOT NULL,
	"representative_national_id_encrypted" text NOT NULL,
	"representative_national_id_last4" text NOT NULL,
	"representative_national_id_lookup" text NOT NULL,
	"mimetype" text NOT NULL,
	"file_encrypted" "bytea",
	"file_key" text,
	"file_deleted_at" timestamp with time zone,
	"status" "registration_certificate_status" DEFAULT 'PENDING' NOT NULL,
	"reviewer_id" uuid,
	"reason" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "organization_verification_evidence" (
	"verification_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"encrypted" "bytea",
	"object_key" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organization_verification_evidence" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "organization_verification_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"verification_id" uuid,
	"reviewer_id" uuid NOT NULL,
	"approved" boolean NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organization_verification_reviews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "organization_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"challenge_id" text NOT NULL,
	"outcome" "verification_outcome" NOT NULL,
	"reasons" text[] NOT NULL,
	"id_card" jsonb,
	"face_match_score" real,
	"live_score" real,
	"actions" text[] NOT NULL,
	"frame_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_verifications_challenge_id_unique" UNIQUE("challenge_id")
);
--> statement-breakpoint
ALTER TABLE "organization_verifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "account_organization_limit_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"from_limit" integer,
	"to_limit" integer,
	"reason" text NOT NULL,
	"changed_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account_organization_limit_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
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
ALTER TABLE "system_users" ADD COLUMN "first_name" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "last_name" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "phone_number" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "phone_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "identity_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "identity_full_name" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "identity_national_id_encrypted" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "identity_national_id_last4" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "identity_national_id_lookup" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "organization_limit" integer;--> statement-breakpoint
ALTER TABLE "organization_identity_details" ADD COLUMN "national_id_lookup" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "website" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "terms_url" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "verification_status" "organization_verification_status" DEFAULT 'NOT_VERIFIED' NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "identity_consents" ADD CONSTRAINT "identity_consents_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_data_alerts" ADD CONSTRAINT "identity_data_alerts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ADD CONSTRAINT "organization_registration_certificates_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_verification_evidence" ADD CONSTRAINT "organization_verification_evidence_verification_id_organization_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."organization_verifications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_verification_evidence" ADD CONSTRAINT "organization_verification_evidence_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_verification_reviews" ADD CONSTRAINT "organization_verification_reviews_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_verification_reviews" ADD CONSTRAINT "organization_verification_reviews_verification_id_organization_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."organization_verifications"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_verifications" ADD CONSTRAINT "organization_verifications_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_organization_limit_changes" ADD CONSTRAINT "account_organization_limit_changes_user_id_system_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."system_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_organization_limit_changes" ADD CONSTRAINT "account_organization_limit_changes_changed_by_id_system_users_id_fk" FOREIGN KEY ("changed_by_id") REFERENCES "public"."system_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_events" ADD CONSTRAINT "onboarding_events_user_id_system_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."system_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_events" ADD CONSTRAINT "onboarding_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "identity_consents_subject_idx" ON "identity_consents" USING btree ("organization_id","user_id","purpose","created_at");--> statement-breakpoint
CREATE INDEX "identity_data_alerts_open_idx" ON "identity_data_alerts" USING btree ("resolved_at","created_at");--> statement-breakpoint
CREATE INDEX "organization_registration_certificates_org_idx" ON "organization_registration_certificates" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "organization_verification_evidence_expiry_idx" ON "organization_verification_evidence" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "organization_verification_reviews_org_idx" ON "organization_verification_reviews" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "organization_verifications_org_idx" ON "organization_verifications" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "account_organization_limit_changes_user_idx" ON "account_organization_limit_changes" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "onboarding_events_user_idx" ON "onboarding_events" USING btree ("user_id","step","created_at");--> statement-breakpoint
CREATE INDEX "onboarding_events_step_idx" ON "onboarding_events" USING btree ("step","created_at");--> statement-breakpoint
CREATE INDEX "organization_identity_details_lookup_idx" ON "organization_identity_details" USING btree ("national_id_lookup");--> statement-breakpoint
ALTER TABLE "system_users" ADD CONSTRAINT "system_users_phone_number_unique" UNIQUE("phone_number");--> statement-breakpoint
ALTER TABLE "system_users" ADD CONSTRAINT "system_users_identity_national_id_lookup_unique" UNIQUE("identity_national_id_lookup");