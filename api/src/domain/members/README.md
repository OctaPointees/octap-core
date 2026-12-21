# Customer membership directory (OCT-71)

Google-authenticated console routes under `/v1/console/organizations/:organizationId/members`
read organization customer enrollments, not organization staff. Active Owner/Developer
membership in an ACTIVE organization is required; only Owners can PATCH a customer's metadata; an Owner or a Developer can block or unblock
(`status` alone; role gaps, Hiếu 2026-12-21), each with a code from their own email.
SYSTEM_ADMIN alone grants no tenant access. All database operations recheck permissions
inside a transaction and constrain every enrollment query by organization ID.

GET list supports `limit` 1–100 (default 25), UUID `cursor`, text `q`,
`status=ACTIVE|BLOCKED` and `levelId`. Results use ascending enrollment UUID
and return `{items,nextCursor}`. `q` searches display name/email/phone with
literal wildcard escaping. GET `/:memberId` adds the current CreditsService balance,
including pending amounts, expiry handling, observation/checkpoint and stale indicators.

GET `/:memberId/transactions` (OCT-268) pages the member's points history newest first:
`limit` 1–100 (default 25) and `cursor`, the last row's id from the previous page, returning
`{items,nextCursor}`. Pages are keyed on (`created_at`, `id`) and the database compares against the
cursor row's own timestamp, so rows sharing a timestamp are neither skipped nor repeated. Each row
carries its status (PENDING until the chain confirms it; an unconfirmed earn shows `estimatedPoints`,
not `pointsAmount`). A cursor that is not one of this member's rows is a 400.
GET `/:memberId/vouchers` lists every voucher the member holds with its ownership status, the same
shape as the API-key `GET /v1/rewards/members/:memberId/vouchers`. Both are Owner or Developer reads;
another organization's member is a 404.

PATCH `/:memberId` accepts status and tenant metadata. It cannot change global customer identity,
staff roles, organization, or balance. Members have no merchant-side id: `externalMemberId` (the
"POS id") was removed in #244, from the API, the CSVs, `member.created` and MCP. Directory rows carry the customer's membership `level`, or null when they have
none or the organization's levels are off (see [membership](../membership/README.md)). The old
enrollment `tier` column is empty and unused; a later release drops it.

New earn and POS reserve acceptance lock organization/enrollment/global-customer eligibility
before holding points or recording operations. Blocked customers cannot create new work;
voucher claim/redeem already enforce the same status rule. Previously accepted work can
still settle/reconcile so blocking cannot strand holds or contradict a chain result.
Replaying an existing earn idempotency key does not create new work.

Web reuses the Business Members route and offers a read-only Developer Members route.
There is no manual enrollment, global user editing, or direct points adjustment here.
