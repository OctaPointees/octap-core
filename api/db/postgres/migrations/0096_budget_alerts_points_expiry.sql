ALTER TYPE "public"."loyalty_tx_status" ADD VALUE 'AWAITING_BUDGET';--> statement-breakpoint
ALTER TABLE "credit_buckets" ADD COLUMN "expired_amount" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_buckets" ADD COLUMN "expiring_notice_days" integer;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "budget_alert_percents" integer[] DEFAULT '{80,95}'::integer[] NOT NULL;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "budget_alert_days_left" integer DEFAULT 14;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "budget_alert_daily_points" bigint;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "budget_alert_quiet_hours" integer;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "budget_alert_email" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "budget_alerts_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "budget_days_alerted_on" date;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "budget_daily_alerted_on" date;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "budget_quiet_alerted_for" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "credit_buckets_live_expiry_idx" ON "credit_buckets" USING btree ("expires_at_ms") WHERE "credit_buckets"."remaining" > 0;--> statement-breakpoint
CREATE INDEX "operations_awaiting_budget_idx" ON "operations" USING btree ("tenant_id","created_at") WHERE "operations"."status" = 'AWAITING_BUDGET';--> statement-breakpoint
ALTER TABLE "credit_buckets" ADD CONSTRAINT "credit_buckets_expired_amount" CHECK ("credit_buckets"."expired_amount" >= 0 and "credit_buckets"."expired_amount" <= "credit_buckets"."amount");--> statement-breakpoint
ALTER TABLE "credit_buckets" ADD CONSTRAINT "credit_buckets_expiring_notice_days" CHECK ("credit_buckets"."expiring_notice_days" is null or "credit_buckets"."expiring_notice_days" in (30, 7));--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_budget_alert_percents" CHECK (cardinality("programs"."budget_alert_percents") between 1 and 5 and 1 <= all("programs"."budget_alert_percents") and 99 >= all("programs"."budget_alert_percents"));--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_budget_alert_days_left" CHECK ("programs"."budget_alert_days_left" is null or "programs"."budget_alert_days_left" between 1 and 365);--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_budget_alert_daily_points" CHECK ("programs"."budget_alert_daily_points" is null or "programs"."budget_alert_daily_points" >= 1);--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_budget_alert_quiet_hours" CHECK ("programs"."budget_alert_quiet_hours" is null or "programs"."budget_alert_quiet_hours" between 1 and 168);--> statement-breakpoint
-- Buckets swept before this migration: spread each EXPIRY transaction's total over the buckets it
-- names, nearest expiry first, at most each bucket's own amount. The total per sweep is exact; how
-- it splits between buckets of one sweep is the best this data allows.
WITH swept AS (
  SELECT b.id, b.amount, t.points_amount AS total,
    sum(b.amount) OVER (PARTITION BY t.id ORDER BY b.expires_at_ms, b.id) - b.amount AS before
  FROM loyalty_transactions t
  CROSS JOIN LATERAL jsonb_array_elements_text(t.metadata -> 'bucketIds') AS ids(id)
  JOIN credit_buckets b ON b.id = ids.id::uuid
  WHERE t.transaction_type = 'EXPIRY' AND jsonb_typeof(t.metadata -> 'bucketIds') = 'array'
)
UPDATE credit_buckets c SET expired_amount = least(s.amount, greatest(0, s.total - s.before))
FROM swept s WHERE c.id = s.id;
