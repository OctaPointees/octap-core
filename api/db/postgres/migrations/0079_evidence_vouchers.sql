ALTER TABLE "operations" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
-- Commands confirmed before the column existed: their last update is the best time known. It only
-- feeds periods sealed from now on (manifest v2) and Trace; a period already sealed (v1) holds no
-- command, so nothing sealed changes.
UPDATE "operations" SET "confirmed_at" = "updated_at" WHERE "status" = 'SUBMITTED';--> statement-breakpoint
ALTER TABLE "evidence_periods" ADD COLUMN "voucher_count" integer;--> statement-breakpoint
ALTER TABLE "evidence_periods" ADD COLUMN "voucher_hash" text;--> statement-breakpoint
CREATE INDEX "voucher_ownership_loyalty_tx_idx" ON "voucher_ownerships" USING btree ("loyalty_transaction_id") WHERE "voucher_ownerships"."loyalty_transaction_id" is not null;--> statement-breakpoint
CREATE INDEX "operations_tenant_confirmed_idx" ON "operations" USING btree ("tenant_id","confirmed_at") WHERE "operations"."confirmed_at" is not null;--> statement-breakpoint
CREATE INDEX "operations_unconfirmed_idx" ON "operations" USING btree ("id") WHERE "operations"."status" = 'SUBMITTED' and "operations"."confirmed_at" is null;