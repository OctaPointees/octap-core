ALTER TYPE "public"."evidence_archive_status" ADD VALUE 'MISMATCH';--> statement-breakpoint
ALTER TABLE "evidence_periods" ADD COLUMN "archive_anchors" jsonb;--> statement-breakpoint
ALTER TABLE "evidence_periods" ADD COLUMN "anchored_in_period_id" uuid;--> statement-breakpoint
ALTER TABLE "evidence_periods" ADD CONSTRAINT "evidence_periods_anchored_in_period_id_evidence_periods_id_fk" FOREIGN KEY ("anchored_in_period_id") REFERENCES "public"."evidence_periods"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "evidence_periods_unanchored_idx" ON "evidence_periods" USING btree ("organization_id","period_start") WHERE "evidence_periods"."archive_status" = 'ARCHIVED' and "evidence_periods"."anchored_in_period_id" is null;