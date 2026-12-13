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
ALTER TABLE "system_users" ADD COLUMN "organization_limit" integer;--> statement-breakpoint
ALTER TABLE "account_organization_limit_changes" ADD CONSTRAINT "account_organization_limit_changes_user_id_system_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."system_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_organization_limit_changes" ADD CONSTRAINT "account_organization_limit_changes_changed_by_id_system_users_id_fk" FOREIGN KEY ("changed_by_id") REFERENCES "public"."system_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_organization_limit_changes_user_idx" ON "account_organization_limit_changes" USING btree ("user_id","created_at");