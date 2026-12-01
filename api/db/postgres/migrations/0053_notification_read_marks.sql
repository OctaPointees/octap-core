CREATE TABLE "notification_read_marks" (
	"system_user_id" uuid NOT NULL,
	"organization_id" uuid,
	"last_read_sequence" bigint DEFAULT 0 NOT NULL,
	"start_sequence" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_read_marks_user_feed_key" UNIQUE NULLS NOT DISTINCT("system_user_id","organization_id")
);
--> statement-breakpoint
ALTER TABLE "notification_read_marks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "notification_read_marks" ADD CONSTRAINT "notification_read_marks_system_user_id_system_users_id_fk" FOREIGN KEY ("system_user_id") REFERENCES "public"."system_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_read_marks" ADD CONSTRAINT "notification_read_marks_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organization_events_org_type_sequence_idx" ON "organization_events" USING btree ("organization_id","type","sequence");--> statement-breakpoint
CREATE INDEX "organization_events_type_sequence_idx" ON "organization_events" USING btree ("type","sequence");