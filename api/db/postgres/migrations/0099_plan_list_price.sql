ALTER TABLE "license_plans" ADD COLUMN "list_price_vnd" integer;--> statement-breakpoint
ALTER TABLE "license_plans" ADD CONSTRAINT "license_plans_list_price_not_negative" CHECK ("license_plans"."list_price_vnd" is null or "license_plans"."list_price_vnd" >= 0);--> statement-breakpoint
-- Real payments at a token amount while the console shows the list price (Khánh, 2026-12-20):
-- every Starter plan charges 9,000 VND a month and every Growth plan 19,000, and shows the price it
-- had (990,000 and 2,990,000 as seeded). Licenses and orders already made keep the price they were
-- made at.
UPDATE "license_plans" SET "list_price_vnd" = "monthly_price_vnd", "monthly_price_vnd" = 9000
  WHERE "tier" = 'STARTER';--> statement-breakpoint
UPDATE "license_plans" SET "list_price_vnd" = "monthly_price_vnd", "monthly_price_vnd" = 19000
  WHERE "tier" = 'GROWTH';
