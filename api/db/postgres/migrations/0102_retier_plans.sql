-- Each plan moves down a tier (Khánh, 2026-12-20): the free trial gets what Starter had, Starter
-- what Growth had (the AI assistant included), and Growth more room. Prices don't change.
-- Copied from the plans as they stand, in this order, so a System Admin's edits move with them.
UPDATE "license_plans" SET "entitlements" = (
    SELECT "entitlements" FROM "license_plans" WHERE "tier" = 'STARTER' AND "active" ORDER BY "created_at" LIMIT 1
  ), "updated_at" = now()
  WHERE "tier" = 'TRIAL' AND EXISTS (SELECT 1 FROM "license_plans" WHERE "tier" = 'STARTER' AND "active");--> statement-breakpoint
UPDATE "license_plans" SET "entitlements" = (
    SELECT "entitlements" FROM "license_plans" WHERE "tier" = 'GROWTH' AND "active" ORDER BY "created_at" LIMIT 1
  ), "updated_at" = now()
  WHERE "tier" = 'STARTER' AND EXISTS (SELECT 1 FROM "license_plans" WHERE "tier" = 'GROWTH' AND "active");--> statement-breakpoint
UPDATE "license_plans" SET "entitlements" = jsonb_set("entitlements", '{limits}', ("entitlements"->'limits') ||
    '{"transactionsMonthly":200000,"members":200000,"apiKeys":20,"teamMembers":20,"assistantTokensMonthly":5000000}'::jsonb),
  "updated_at" = now()
  WHERE "tier" = 'GROWTH';--> statement-breakpoint
-- Starter and Growth only gain, so the licenses on them still in force (or in grace, or queued) and
-- the orders waiting to be paid get the new plan, as 0061 and 0100 did. A trial already granted
-- keeps what it was given until it ends (at most 14 days), as 0098 did: it would only lose.
UPDATE "licenses" SET "entitlements" = "license_plans"."entitlements"
  FROM "license_plans"
  WHERE "licenses"."plan_id" = "license_plans"."id" AND "licenses"."tier" IN ('STARTER', 'GROWTH')
    AND "licenses"."replaced_by_license_id" IS NULL AND "licenses"."ends_at" > now() - interval '7 days';--> statement-breakpoint
UPDATE "license_orders" SET "entitlements" = "license_plans"."entitlements"
  FROM "license_plans"
  WHERE "license_orders"."plan_id" = "license_plans"."id" AND "license_orders"."tier" IN ('STARTER', 'GROWTH')
    AND "license_orders"."status" = 'PENDING';
