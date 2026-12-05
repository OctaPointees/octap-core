ALTER TABLE "loyalty_transactions" ADD COLUMN "multiplier_bps" integer DEFAULT 10000 NOT NULL;--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD COLUMN "level_id" uuid;--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD COLUMN "level_name" text;--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD COLUMN "level_multiplier_bps" integer;--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD COLUMN "level_bonus_points" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "membership_levels" ADD COLUMN "multiplier_bps" integer DEFAULT 10000 NOT NULL;--> statement-breakpoint
-- Earns a campaign boosted before OCT-411 get that campaign's multiplier: it is what the chain applied.
UPDATE "loyalty_transactions" AS t SET "multiplier_bps" = c."multiplier_bps"
FROM "campaigns" AS c
WHERE t."transaction_type" = 'EARN' AND t."campaign_id" = c."id" AND t."organization_id" = c."organization_id"
  AND c."multiplier_bps" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD CONSTRAINT "loyalty_tx_multiplier" CHECK ("loyalty_transactions"."multiplier_bps" between 10000 and 100000);--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD CONSTRAINT "loyalty_tx_level_boost" CHECK (("loyalty_transactions"."level_id" is null) = ("loyalty_transactions"."level_multiplier_bps" is null) and ("loyalty_transactions"."level_id" is null) = ("loyalty_transactions"."level_name" is null) and ("loyalty_transactions"."level_multiplier_bps" is null or "loyalty_transactions"."level_multiplier_bps" between 10001 and 100000));--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD CONSTRAINT "loyalty_tx_level_bonus" CHECK ("loyalty_transactions"."level_bonus_points" >= 0 and ("loyalty_transactions"."level_id" is not null or "loyalty_transactions"."level_bonus_points" = 0));--> statement-breakpoint
ALTER TABLE "membership_levels" ADD CONSTRAINT "membership_levels_multiplier" CHECK ("membership_levels"."multiplier_bps" between 10000 and 100000);