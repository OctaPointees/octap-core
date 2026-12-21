CREATE TABLE "platform_audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sequence" bigint GENERATED ALWAYS AS IDENTITY (sequence name "platform_audit_log_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_type" "audit_actor_type" NOT NULL,
	"actor_id" uuid,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text,
	"request_id" uuid,
	"changes" jsonb,
	CONSTRAINT "platform_audit_log_sequence_unique" UNIQUE("sequence"),
	CONSTRAINT "platform_audit_log_actor" CHECK (("platform_audit_log"."actor_type" = 'SYSTEM') = ("platform_audit_log"."actor_id" is null))
);
--> statement-breakpoint
ALTER TABLE "platform_audit_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "platform_audit_log_actor_idx" ON "platform_audit_log" USING btree ("actor_type","actor_id","sequence");--> statement-breakpoint
CREATE INDEX "platform_audit_log_target_idx" ON "platform_audit_log" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "platform_audit_log_occurred_idx" ON "platform_audit_log" USING btree ("occurred_at","sequence");--> statement-breakpoint
CREATE FUNCTION "platform_audit_log_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'platform_audit_log is append-only: % is not allowed', TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "platform_audit_log_append_only" BEFORE UPDATE OR DELETE ON "platform_audit_log" FOR EACH ROW EXECUTE FUNCTION "platform_audit_log_append_only"();--> statement-breakpoint
CREATE TRIGGER "platform_audit_log_no_truncate" BEFORE TRUNCATE ON "platform_audit_log" FOR EACH STATEMENT EXECUTE FUNCTION "platform_audit_log_append_only"();
