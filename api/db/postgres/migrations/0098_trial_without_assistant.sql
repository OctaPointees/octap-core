-- The free trial no longer includes the AI assistant (Khánh, 2026-12-20): each turn costs OctaP
-- OpenAI tokens, and a trial is for trying the loyalty program. Only the plan changes: a trial
-- license already granted keeps what it was given until it ends (at most 14 days), as editing a
-- plan never changes a license.
UPDATE "license_plans" SET "entitlements" = jsonb_set("entitlements", '{features}', ("entitlements"->'features') - 'assistant')
  WHERE "tier" = 'TRIAL' AND ("entitlements"->'features') ? 'assistant';
