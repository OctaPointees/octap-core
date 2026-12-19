CREATE TABLE "organization_authorization_papers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"certificate_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"files" jsonb NOT NULL,
	"file_encrypted" "bytea",
	"file_key" text,
	"file_deleted_at" timestamp with time zone,
	"certificate_read" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_authorization_papers_certificate_id_unique" UNIQUE("certificate_id")
);
--> statement-breakpoint
ALTER TABLE "organization_authorization_papers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_authorization_papers" ADD CONSTRAINT "organization_authorization_papers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_authorization_papers" ADD CONSTRAINT "organization_authorization_papers_certificate_id_organization_registration_certificates_id_fk" FOREIGN KEY ("certificate_id") REFERENCES "public"."organization_registration_certificates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organization_authorization_papers_org_idx" ON "organization_authorization_papers" USING btree ("organization_id","created_at");