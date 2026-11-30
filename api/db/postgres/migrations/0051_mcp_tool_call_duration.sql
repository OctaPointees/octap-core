ALTER TABLE "mcp_tool_calls" ADD COLUMN "duration_ms" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "mcp_tool_calls_guard_update"() RETURNS trigger LANGUAGE plpgsql AS $$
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
  -- Core's time on the call only grows: each request adds its own.
  IF NEW.duration_ms < OLD.duration_ms THEN
    RAISE EXCEPTION 'mcp_tool_calls: a call''s duration only grows';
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
$$;
