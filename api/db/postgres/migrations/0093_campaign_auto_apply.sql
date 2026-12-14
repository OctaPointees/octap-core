ALTER TABLE "loyalty_transactions" ADD COLUMN "campaign_auto_applied" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "auto_apply" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "campaigns_org_auto_apply_idx" ON "campaigns" USING btree ("organization_id") WHERE "campaigns"."auto_apply" and "campaigns"."status" = 'ACTIVE';--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD CONSTRAINT "loyalty_tx_campaign_auto_applied" CHECK (not "loyalty_transactions"."campaign_auto_applied" or "loyalty_transactions"."campaign_id" is not null);--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_auto_apply_boosts" CHECK (not "campaigns"."auto_apply" or "campaigns"."multiplier_bps" is not null);