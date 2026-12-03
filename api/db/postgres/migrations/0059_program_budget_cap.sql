ALTER TYPE "public"."change_request_type" ADD VALUE 'PROGRAM_CAP_CHANGE';--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "budget_cap" bigint;--> statement-breakpoint
-- An existing program keeps exactly what it is funded with as its cap: nothing is loosened.
UPDATE "programs" SET "budget_cap" = "total_budget" + coalesce((
  SELECT sum(("operations"."payload" ->> 'amount')::bigint) FROM "operations"
  WHERE "operations"."tenant_id" = "programs"."organization_id"
    AND "operations"."command_type" = 'ORGANIZATION_BUDGET_TOP_UP'
    AND "operations"."status" <> 'FAILED'
), 0);--> statement-breakpoint
ALTER TABLE "programs" ALTER COLUMN "budget_cap" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_budget_cap_covers_initial_budget" CHECK ("programs"."budget_cap" >= "programs"."total_budget");
--> statement-breakpoint
-- A top-up no longer waits for review, so one still waiting can never be decided: cancel it. The
-- Owner sends it again, and it applies at once if it fits within the cap.
UPDATE "organization_change_requests" SET "status" = 'CANCELLED', "updated_at" = now()
-- Compared as text: run in one transaction with 0020, an enum value added there can't be used yet.
WHERE "request_type"::text = 'BUDGET_TOP_UP' AND "status" = 'PENDING';
