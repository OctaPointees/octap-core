CREATE TABLE "unrecognised_activities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"organization_end_user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"digest" text NOT NULL,
	"event_index" integer NOT NULL,
	"reference" text NOT NULL,
	"points_amount" bigint NOT NULL,
	"voucher_ownership_id" uuid,
	"sender" text NOT NULL,
	"gas_owner" text,
	"taken_transaction_id" uuid,
	"refund_status" text DEFAULT 'PENDING' NOT NULL,
	"refund_attempts" integer DEFAULT 0 NOT NULL,
	"refund_next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"refund_error" text,
	"refund_digest" text,
	"refund_transaction_id" uuid,
	"replacement_ownership_id" uuid,
	"refunded_at" timestamp with time zone,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "unrecognised_activities_kind" CHECK ("unrecognised_activities"."kind" in ('SPEND', 'CLAIM', 'USE')),
	CONSTRAINT "unrecognised_activities_refund_status" CHECK ("unrecognised_activities"."refund_status" in ('PENDING', 'DONE', 'FAILED')),
	CONSTRAINT "unrecognised_activities_use_has_voucher" CHECK (("unrecognised_activities"."kind" = 'USE') = ("unrecognised_activities"."voucher_ownership_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "unrecognised_activities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "unrecognised_activities" ADD CONSTRAINT "unrecognised_activities_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unrecognised_activities" ADD CONSTRAINT "unrecognised_activities_organization_end_user_id_organization_end_users_id_fk" FOREIGN KEY ("organization_end_user_id") REFERENCES "public"."organization_end_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "unrecognised_activities_event_idx" ON "unrecognised_activities" USING btree ("digest","event_index");--> statement-breakpoint
CREATE INDEX "unrecognised_activities_refund_due_idx" ON "unrecognised_activities" USING btree ("refund_status","refund_next_attempt_at");--> statement-breakpoint
CREATE INDEX "unrecognised_activities_org_idx" ON "unrecognised_activities" USING btree ("organization_id","detected_at");--> statement-breakpoint
CREATE POLICY "tenant_can_view_own_unrecognised_activities" ON "unrecognised_activities" AS PERMISSIVE FOR SELECT TO "authenticated" USING ("unrecognised_activities"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));