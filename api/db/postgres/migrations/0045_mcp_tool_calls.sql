CREATE TYPE "public"."mcp_tool_call_outcome" AS ENUM('SUCCESS', 'DENIED', 'ERROR');--> statement-breakpoint
CREATE TABLE "mcp_tool_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sequence" bigint GENERATED ALWAYS AS IDENTITY (sequence name "mcp_tool_calls_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"call_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"persona" text NOT NULL,
	"tool" text NOT NULL,
	"outcome" "mcp_tool_call_outcome" NOT NULL,
	"http_status" integer NOT NULL,
	"request_id" uuid,
	"target_type" text,
	"target_id" text,
	"confirmation_id" text,
	"idempotency_key" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_tool_calls_sequence_unique" UNIQUE("sequence"),
	CONSTRAINT "mcp_tool_calls_call_unique" UNIQUE("organization_id","user_id","call_id","tool"),
	CONSTRAINT "mcp_tool_calls_persona" CHECK ("mcp_tool_calls"."persona" in ('BUSINESS_OWNER', 'BUSINESS_DEVELOPER'))
);
--> statement-breakpoint
ALTER TABLE "mcp_tool_calls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "mcp_tool_calls" ADD CONSTRAINT "mcp_tool_calls_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_tool_calls_org_sequence_idx" ON "mcp_tool_calls" USING btree ("organization_id","sequence");--> statement-breakpoint
CREATE INDEX "mcp_tool_calls_org_occurred_idx" ON "mcp_tool_calls" USING btree ("organization_id","occurred_at","sequence");--> statement-breakpoint
CREATE INDEX "mcp_tool_calls_org_user_idx" ON "mcp_tool_calls" USING btree ("organization_id","user_id","occurred_at");--> statement-breakpoint
CREATE INDEX "mcp_tool_calls_occurred_idx" ON "mcp_tool_calls" USING btree ("occurred_at");--> statement-breakpoint
CREATE POLICY "tenant_read_mcp_tool_calls" ON "mcp_tool_calls" AS PERMISSIVE FOR SELECT TO "authenticated" USING ("mcp_tool_calls"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE POLICY "tenant_insert_mcp_tool_calls" ON "mcp_tool_calls" AS PERMISSIVE FOR INSERT TO "authenticated" WITH CHECK ("mcp_tool_calls"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE POLICY "tenant_update_mcp_tool_calls" ON "mcp_tool_calls" AS PERMISSIVE FOR UPDATE TO "authenticated" USING ("mcp_tool_calls"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))) WITH CHECK ("mcp_tool_calls"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE FUNCTION "mcp_tool_calls_guard_update"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Who, what and when never change.
  IF (NEW.id, NEW.sequence, NEW.organization_id, NEW.user_id, NEW.call_id, NEW.client_id, NEW.persona, NEW.tool, NEW.occurred_at)
     IS DISTINCT FROM (OLD.id, OLD.sequence, OLD.organization_id, OLD.user_id, OLD.call_id, OLD.client_id, OLD.persona, OLD.tool, OLD.occurred_at) THEN
    RAISE EXCEPTION 'mcp_tool_calls: only the outcome and the write fields of a call can change';
  END IF;
  -- The outcome changes once, from SUCCESS to a failure, together with the status and request id it comes from.
  IF (NEW.outcome, NEW.http_status, NEW.request_id) IS DISTINCT FROM (OLD.outcome, OLD.http_status, OLD.request_id)
     AND NOT (OLD.outcome = 'SUCCESS' AND NEW.outcome <> 'SUCCESS') THEN
    RAISE EXCEPTION 'mcp_tool_calls: a call''s outcome only changes from SUCCESS to a failure';
  END IF;
  -- Write fields are set once.
  IF (OLD.target_type IS NOT NULL AND NEW.target_type IS DISTINCT FROM OLD.target_type)
     OR (OLD.target_id IS NOT NULL AND NEW.target_id IS DISTINCT FROM OLD.target_id)
     OR (OLD.confirmation_id IS NOT NULL AND NEW.confirmation_id IS DISTINCT FROM OLD.confirmation_id)
     OR (OLD.idempotency_key IS NOT NULL AND NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key) THEN
    RAISE EXCEPTION 'mcp_tool_calls: a call''s write fields are set once';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "mcp_tool_calls_guard_update" BEFORE UPDATE ON "mcp_tool_calls" FOR EACH ROW EXECUTE FUNCTION "mcp_tool_calls_guard_update"();
