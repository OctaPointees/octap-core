ALTER TABLE "loyalty_transactions" ADD COLUMN "campaign_auto_applied" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "voucher_ownerships" ADD COLUMN "campaign_id" uuid;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "auto_apply" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" ADD COLUMN "campaign_id" uuid;--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" ADD COLUMN "campaign_auto_applied" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "voucher_ownerships" ADD CONSTRAINT "voucher_ownerships_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" ADD CONSTRAINT "sandbox_tx_campaign_fk" FOREIGN KEY ("organization_id","campaign_id") REFERENCES "public"."campaigns"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "voucher_ownership_campaign_idx" ON "voucher_ownerships" USING btree ("campaign_id") WHERE "voucher_ownerships"."campaign_id" is not null;--> statement-breakpoint
CREATE INDEX "campaigns_org_auto_apply_idx" ON "campaigns" USING btree ("organization_id") WHERE "campaigns"."auto_apply" and "campaigns"."status" = 'ACTIVE';--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD CONSTRAINT "loyalty_tx_campaign_auto_applied" CHECK (not "loyalty_transactions"."campaign_auto_applied" or "loyalty_transactions"."campaign_id" is not null);--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_auto_apply_boosts" CHECK (not "campaigns"."auto_apply" or "campaigns"."multiplier_bps" is not null);--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" ADD CONSTRAINT "sandbox_tx_campaign_auto_applied" CHECK (not "sandbox_loyalty_transactions"."campaign_auto_applied" or "sandbox_loyalty_transactions"."campaign_id" is not null);--> statement-breakpoint
-- Until now a voucher never left its campaign, so its campaign is where each of its copies was claimed.
UPDATE "voucher_ownerships" SET "campaign_id" = "vouchers"."campaign_id" FROM "vouchers" WHERE "vouchers"."id" = "voucher_ownerships"."voucher_id" AND "vouchers"."campaign_id" IS NOT NULL;
