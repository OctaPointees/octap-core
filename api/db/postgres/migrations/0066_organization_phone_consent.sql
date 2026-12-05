ALTER TABLE "organization_end_users" ADD COLUMN "phone_consent_at" timestamp with time zone;--> statement-breakpoint
-- A customer agreed to share their number once, with the business they signed up with (OCT-280): the
-- first one they joined keeps that consent. Every other business sees their number only once they agree.
UPDATE "organization_end_users" SET "phone_consent_at" = "end_users"."phone_consent_at"
FROM "end_users"
WHERE "organization_end_users"."end_user_id" = "end_users"."id"
  AND "end_users"."phone_consent_at" IS NOT NULL
  AND "organization_end_users"."id" = (
    SELECT "first"."id" FROM "organization_end_users" AS "first"
    WHERE "first"."end_user_id" = "end_users"."id"
    ORDER BY "first"."joined_at", "first"."created_at", "first"."id"
    LIMIT 1
  );
