CREATE TYPE "public"."registration_certificate_status" AS ENUM('PENDING', 'ACCEPTED', 'REJECTED', 'REPLACED');--> statement-breakpoint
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
	"file_encrypted" "bytea" NOT NULL,
	"status" "registration_certificate_status" DEFAULT 'PENDING' NOT NULL,
	"reviewer_id" uuid,
	"reason" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ADD CONSTRAINT "organization_registration_certificates_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organization_registration_certificates_org_idx" ON "organization_registration_certificates" USING btree ("organization_id","created_at");