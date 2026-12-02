CREATE TABLE "platform_announcements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"link" text,
	"severity" text NOT NULL,
	"all_organizations" boolean NOT NULL,
	"target_count" integer NOT NULL,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_announcements_severity" CHECK ("platform_announcements"."severity" in ('INFO', 'WARNING')),
	CONSTRAINT "platform_announcements_target_count" CHECK ("platform_announcements"."target_count" > 0)
);
--> statement-breakpoint
ALTER TABLE "platform_announcements" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "platform_announcements" ADD CONSTRAINT "platform_announcements_created_by_id_system_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."system_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "platform_announcements_created_idx" ON "platform_announcements" USING btree ("created_at","id");