CREATE TABLE "founder_change_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"change_request_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"uploaded_by_id" uuid NOT NULL,
	"mimetype" text NOT NULL,
	"size" integer NOT NULL,
	"file_encrypted" "bytea",
	"file_key" text,
	"file_deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "founder_change_documents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "person_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"challenge_id" text NOT NULL,
	"outcome" "verification_outcome" NOT NULL,
	"reasons" text[] NOT NULL,
	"national_id_last4" text,
	"card_name" text,
	"face_match_score" real,
	"live_score" real,
	"consent_version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "person_verifications_challenge_id_unique" UNIQUE("challenge_id")
);
--> statement-breakpoint
ALTER TABLE "person_verifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "founding_owner_id" uuid;--> statement-breakpoint
ALTER TABLE "founder_change_documents" ADD CONSTRAINT "founder_change_documents_change_request_id_organization_change_requests_id_fk" FOREIGN KEY ("change_request_id") REFERENCES "public"."organization_change_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "founder_change_documents" ADD CONSTRAINT "founder_change_documents_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_verifications" ADD CONSTRAINT "person_verifications_user_id_system_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."system_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "founder_change_documents_request_idx" ON "founder_change_documents" USING btree ("change_request_id");--> statement-breakpoint
CREATE INDEX "person_verifications_user_idx" ON "person_verifications" USING btree ("user_id","created_at");--> statement-breakpoint
-- The founder of each existing organization: the approved application's initial Owner, else its
-- applicant, else (organizations a System Admin gave their first Owner) the earliest Owner.
UPDATE "organizations" o SET "founding_owner_id" = coalesce(
  (SELECT CASE
            WHEN r."payload"->>'initialOwnerId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN (r."payload"->>'initialOwnerId')::uuid
            ELSE r."requested_by_id"
          END
     FROM "organization_change_requests" r
    WHERE r."organization_id" = o."id" AND r."request_type" = 'CREATE_ORGANIZATION' AND r."status" = 'APPROVED'
    ORDER BY r."created_at" LIMIT 1),
  (SELECT m."system_user_id" FROM "organization_memberships" m
    WHERE m."organization_id" = o."id" AND m."role" = 'OWNER'
    ORDER BY m."created_at" LIMIT 1)
);
