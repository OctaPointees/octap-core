ALTER TABLE "license_usage" ADD COLUMN "assistant_tokens" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "license_usage" ADD COLUMN "assistant_warned_80_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "license_usage" ADD COLUMN "assistant_warned_100_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "license_usage" ADD CONSTRAINT "license_usage_assistant_tokens_not_negative" CHECK ("license_usage"."assistant_tokens" >= 0);--> statement-breakpoint
-- A monthly AI assistant token allowance per plan (Khánh, 2026-12-20), a ceiling on what each
-- organization's assistant costs OctaP: Growth 2,000,000 tokens a license month, Enterprise
-- 10,000,000; the plans without the assistant (Trial, Starter) none. Licenses and waiting orders on
-- Growth or Enterprise get it too, as 0061 did for membership levels, so the ceiling holds for the
-- organizations already using the assistant. The System Admin changes it per plan.
UPDATE "license_plans" SET "entitlements" = jsonb_set("entitlements", '{limits,assistantTokensMonthly}',
  CASE "tier" WHEN 'GROWTH' THEN '2000000'::jsonb WHEN 'ENTERPRISE' THEN '10000000'::jsonb ELSE 'null'::jsonb END);--> statement-breakpoint
UPDATE "licenses" SET "entitlements" = jsonb_set("entitlements", '{limits,assistantTokensMonthly}',
  CASE "tier" WHEN 'GROWTH' THEN '2000000'::jsonb WHEN 'ENTERPRISE' THEN '10000000'::jsonb ELSE 'null'::jsonb END);--> statement-breakpoint
UPDATE "license_orders" SET "entitlements" = jsonb_set("entitlements", '{limits,assistantTokensMonthly}',
  CASE "tier" WHEN 'GROWTH' THEN '2000000'::jsonb WHEN 'ENTERPRISE' THEN '10000000'::jsonb ELSE 'null'::jsonb END);
