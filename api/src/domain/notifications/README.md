# Notifications domain (OCT-30)

In-app notifications for the business console (Owner, Business Developer) and the platform portal
(System Admin). Notifications are not emailed yet. Core can send email now (`domain/mail`: codes and
invitations), so a notification email would be one more kind of queued email.

## Two layers

- **Feed and unread count.** The organization events (`organization_events`, the outbox of
  OCT-325) that need a person, newest first. Each user has one read mark per feed
  (`notification_read_marks`: an organization's console feed, or the platform feed). Events past the
  mark are unread. Reading moves the mark and does nothing else.
  A user's first look at a feed sets both their read mark and their **start** at the latest event.
  The feed's main view shows only what came after their start, so a newcomer's bell starts empty
  with nothing unread. What came before (up to 30 days, for their role) is read only when asked
  for (`earlier=true`, behind a "show earlier" control the page offers when `hasEarlier` is true),
  and it is all already read.
- **Open items.** Things still waiting for someone, read live from their own records:

  | Kind | Who | Waiting while | Resolved by |
  | --- | --- | --- | --- |
  | `voucherApproval` | Owner | the approval request is PENDING | approve, reject, withdraw |
  | `campaignApproval` | Owner | a campaign a Business Developer drafted is a DRAFT and its window has not passed | activating it (its approval), archiving it, its window passing |
  | `voucherPublishFailed` | Owner, Business Developer | the voucher's publish FAILED and it is not archived or expired | activating it again, archiving |
  | `licenseRenewal` | Owner | the license in force is in grace or expired, and the organization isn't closing | a renewal or an upgrade |
  | `authorizationRenewal` | Owner | a company verified through an authorization letter has `AUTHORIZATION_REMINDER_DAYS` (14) or fewer left, and no next letter was sent (`urgent` within 3) | sending the next letter, or its expiry |
  | `paymentUnderpaid` | Owner | short transfers paid part of an order still open | paying the rest, the order expiring or being canceled |
  | `organizationApplication` | System Admin | a `CREATE_ORGANIZATION` request is PENDING | approve, reject |
  | `changeRequest` | System Admin | any other change request is PENDING | approve, reject, cancel |
  | `paymentTransfer` | System Admin | a transfer is UNMATCHED, or MATCHED with an overpayment not all refunded | pay, refund, ignore |

  An open item never leaves because it was read or because its toast was dismissed. Nothing copies
  them into a table, so they cannot drift from the records they describe.

## Which events notify

`NOTIFICATION_RULES` in `@octap/contracts` is the single source of truth, shared with the frontend.
It is typed over every `OrganizationEventType`, so a new event type does not compile until it says
whether it notifies. A rule gives:

- `console`: an audience (`OWNER`, or `MEMBER` for the Owner and Business Developers; Owner ⊇ BD)
  and a severity from the payload: `ACTION` (someone must act), `WARNING` (a threshold or a failure)
  or `INFO` (a result worth knowing). Billing, budget, program terms and change requests are
  Owner-only.
- `platform`: a severity for the System Admin, or `null` for a payload that doesn't concern them
  (a license reminder before grace).
- `groupBy`: a payload field. Events of the type with the same value in the same clock-aligned
  15-minute bucket show as one entry with a count; the first one appears at once. Each event is
  still recorded on its own. Today: `credits.earn.failed` by `failureCode`. A group with a new event
  past the read mark is unread again, counted once.
- `resolves`: open items a client should refetch when the event arrives.

Routine successes (an earn, a claim, a redemption, a voucher created, a test ping) never notify.

## Routes

Console, for an active Owner or Business Developer of an active organization:

- `GET /v1/console/organizations/:id/notifications/summary`: `{ unread, openItems, lastReadSequence }`.
- `GET /v1/console/organizations/:id/notifications?beforeSequence=&limit=&earlier=`: the feed for the
  caller's role; the main view, or with `earlier=true` what came before the caller's start.
- `GET /v1/console/organizations/:id/notifications/open-items`
- `POST /v1/console/organizations/:id/notifications/read` `{ upToSequence }`: the mark only moves
  forward, and never past the latest event.

New events reach an open console through the event stream (`…/events`, OCT-326). The client looks
the type up in `NOTIFICATION_RULES` for the caller's role to decide on a toast and on what to
refetch. The stream is not filtered by role on the server: its messages carry ids only, and these
routes check the role.

Platform, for a System Admin, polled (there is no platform stream):

- `GET /v1/platform/notifications/summary`: unread count, open items, the busiest organizations.
- `GET /v1/platform/notifications?organizationId=&severity=&beforeSequence=&limit=`: the feed across
  organizations. Reading one organization's feed is recorded in its audit log
  (`platform.notifications.read`), like its other records. The feed across organizations is not:
  OCT-352's rule records a System Admin's read of one organization's own records, and leaves
  cross-organization lists and aggregates unrecorded (each organization's log would get a row on
  every poll, and the list shows only what went wrong, never member or transaction data).
- `GET /v1/platform/notifications/open-items?organizationId=`: grouped by organization, the busiest
  first; transfers that name no organization form a group of their own.
- `POST /v1/platform/notifications/read` `{ upToSequence }`

## Internal events

A change request's decision is recorded as `organization.change_request.decided`
(`recordInternalEvent`): an outbox row the stream and notifications read, never queued for a
webhook endpoint, and not audited again (the decision writes its own audit row). An organization
application's decision records none: a rejected organization is archived, an approved Owner is just
arriving. Making it a webhook later means moving the type into `WebhookEventType`.

The first transaction of a license month refused with 402 (110% of the limit, or an expired
license) is recorded as `license.limit_refused` (OCT-346): an Owner `ACTION` (customers are being
turned away) and a platform `WARNING`. Later ones that month only add to
`license_usage.refused_transactions`, so the feed isn't flooded; a refused member, API key or team
member is only counted. `license.usage_threshold` reaches the platform at 100% only.

## Platform announcements (OCT-396)

A System Admin tells organizations something themselves, such as planned maintenance or new prices:

- `POST /v1/platform/announcements` `{ title, body?, link?, severity?, organizationIds | allOrganizations }`:
  `title` up to 120 characters, `body` up to 1000, `link` https only, `severity` `INFO` (default) or
  `WARNING`. Named organizations must exist and be active (404, 409), at most 500; `allOrganizations`
  means every organization active now.
- `GET /v1/platform/announcements?cursor=&limit=`: what was sent, newest first, with how many
  organizations each reached and who sent it.

One transaction writes the `platform_announcements` row, then for each target organization a
`platform.announcement` event (`organization_events`, in-app only, never a webhook) carrying the
announcement's id and text, and a `platform_announcement.sent` audit row. Every active member sees it
(audience `MEMBER`), with the severity the admin chose, live on the stream (subject
`{ kind: 'announcement', id }`) and in the feed. A sent announcement is never edited or deleted: a
correction is a new one.

## Limits

- The feed shows the outbox's last 30 days (`EventRetentionWorker`). A page reads only the
  notifying types below its cursor, through `(organization_id, type, sequence)` and
  `(type, sequence)`: its cost follows the notifications, not the routine events around them.
- A page skips what a filter leaves out, so it can hold fewer than `limit` items and still have a
  next one (`nextBeforeSequence`).
- The unread count stops at `NOTIFICATION_UNREAD_CAP` (100): show "99+".
