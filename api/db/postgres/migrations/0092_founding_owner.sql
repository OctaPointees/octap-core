ALTER TABLE "organizations" ADD COLUMN "founding_owner_id" uuid;--> statement-breakpoint
-- The founder of each existing organization: the approved application's initial Owner, else its
-- applicant, else (organizations a System Admin gave their first Owner) the earliest Owner.
UPDATE "organizations" o SET "founding_owner_id" = coalesce(
  (SELECT CASE
            WHEN r."payload"->>'initialOwnerId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN (r."payload"->>'initialOwnerId')::uuid
            ELSE r."requested_by_id"
          END
     FROM "organization_change_requests" r
    WHERE r."organization_id" = o."id" AND r."request_type" = 'CREATE_ORGANIZATION' AND r."status" = 'APPROVED'
    ORDER BY r."created_at" LIMIT 1),
  (SELECT m."system_user_id" FROM "organization_memberships" m
    WHERE m."organization_id" = o."id" AND m."role" = 'OWNER'
    ORDER BY m."created_at" LIMIT 1)
);
