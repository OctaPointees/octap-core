CREATE TABLE "assistant_turn_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"persona" text NOT NULL,
	"request_id" uuid NOT NULL,
	"model" text NOT NULL,
	"outcome" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"cache_read_tokens" integer NOT NULL,
	"model_calls" integer NOT NULL,
	"partial" boolean DEFAULT false NOT NULL,
	"tool_calls" integer NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assistant_turn_usage_request_id_unique" UNIQUE("request_id"),
	CONSTRAINT "assistant_turn_usage_persona" CHECK ("assistant_turn_usage"."persona" in ('BUSINESS_OWNER', 'BUSINESS_DEVELOPER')),
	CONSTRAINT "assistant_turn_usage_outcome" CHECK ("assistant_turn_usage"."outcome" in ('complete', 'tool_limit', 'length', 'refused', 'error', 'aborted')),
	CONSTRAINT "assistant_turn_usage_counts" CHECK ("assistant_turn_usage"."input_tokens" >= 0 and "assistant_turn_usage"."output_tokens" >= 0 and "assistant_turn_usage"."cache_read_tokens" >= 0 and "assistant_turn_usage"."model_calls" >= 0 and "assistant_turn_usage"."tool_calls" >= 0)
);
--> statement-breakpoint
ALTER TABLE "assistant_turn_usage" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "assistant_turn_usage" ADD CONSTRAINT "assistant_turn_usage_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assistant_turn_usage_org_occurred_idx" ON "assistant_turn_usage" USING btree ("organization_id","occurred_at");--> statement-breakpoint
CREATE INDEX "assistant_turn_usage_org_user_idx" ON "assistant_turn_usage" USING btree ("organization_id","user_id","occurred_at");--> statement-breakpoint
CREATE POLICY "tenant_read_assistant_turn_usage" ON "assistant_turn_usage" AS PERMISSIVE FOR SELECT TO "authenticated" USING ("assistant_turn_usage"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE POLICY "tenant_insert_assistant_turn_usage" ON "assistant_turn_usage" AS PERMISSIVE FOR INSERT TO "authenticated" WITH CHECK ("assistant_turn_usage"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));