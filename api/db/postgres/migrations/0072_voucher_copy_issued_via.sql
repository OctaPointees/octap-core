CREATE TYPE "public"."voucher_issued_via" AS ENUM('PAID_CLAIM', 'FREE_CLAIM', 'GRANT', 'REISSUE');--> statement-breakpoint
ALTER TABLE "voucher_ownerships" ADD COLUMN "issued_via" "voucher_issued_via";--> statement-breakpoint
CREATE INDEX "voucher_ownership_voucher_claimed_idx" ON "voucher_ownerships" USING btree ("voucher_id","claimed_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "operations_voucher_copy_idx" ON "operations" USING btree ("tenant_id",("payload" ->> 'voucherOwnershipId')) WHERE "operations"."command_type" in ('VOUCHER_GRANT', 'VOUCHER_USE_RESERVE');--> statement-breakpoint
CREATE INDEX "operations_voucher_copies_idx" ON "operations" USING gin (("payload" -> 'voucherOwnershipIds')) WHERE "operations"."command_type" = 'VOUCHER_USE_RESERVE';--> statement-breakpoint
-- Backfill from what each copy's rows tell. A free voucher's copy stays NULL: a grant and a free claim
-- left the same rows (the grant flag was not kept once the command was queued).
UPDATE "voucher_ownerships" SET "issued_via" = 'REISSUE' WHERE "reissued_from_ownership_id" IS NOT NULL;--> statement-breakpoint
UPDATE "voucher_ownerships" SET "issued_via" = 'PAID_CLAIM' WHERE "issued_via" IS NULL AND "loyalty_transaction_id" IS NOT NULL;--> statement-breakpoint
UPDATE "voucher_ownerships" o SET "issued_via" = 'GRANT' FROM "vouchers" v WHERE o."voucher_id" = v."id" AND o."issued_via" IS NULL AND v."points_cost" > 0;
