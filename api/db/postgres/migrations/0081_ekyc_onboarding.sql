CREATE TYPE "public"."organization_verification_status" AS ENUM('NOT_VERIFIED', 'IN_REVIEW', 'VERIFIED', 'REJECTED');--> statement-breakpoint
CREATE TYPE "public"."verification_outcome" AS ENUM('PASSED', 'REVIEW', 'FAILED');--> statement-breakpoint
CREATE TABLE "organization_verification_evidence" (
	"verification_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"encrypted" "bytea" NOT NULL,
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
ALTER TABLE "system_users" ADD COLUMN "phone_number" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "phone_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_identity_details" ADD COLUMN "national_id_lookup" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "terms_url" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "verification_status" "organization_verification_status" DEFAULT 'NOT_VERIFIED' NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_verification_evidence" ADD CONSTRAINT "organization_verification_evidence_verification_id_organization_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."organization_verifications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_verification_evidence" ADD CONSTRAINT "organization_verification_evidence_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_verification_reviews" ADD CONSTRAINT "organization_verification_reviews_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_verification_reviews" ADD CONSTRAINT "organization_verification_reviews_verification_id_organization_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."organization_verifications"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_verifications" ADD CONSTRAINT "organization_verifications_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organization_verification_evidence_expiry_idx" ON "organization_verification_evidence" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "organization_verification_reviews_org_idx" ON "organization_verification_reviews" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "organization_verifications_org_idx" ON "organization_verifications" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "organization_identity_details_lookup_idx" ON "organization_identity_details" USING btree ("national_id_lookup");--> statement-breakpoint
ALTER TABLE "system_users" ADD CONSTRAINT "system_users_phone_number_unique" UNIQUE("phone_number");