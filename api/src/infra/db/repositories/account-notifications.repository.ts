import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { AccountNotification, AccountNotificationKind, AccountNotifications } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import { auditLog } from '../schema/audit.schema.js';
import { organizationEvents } from '../schema/events.schema.js';
import {
  organizationAuthorizationPapers,
  organizationRegistrationCertificates,
  organizations,
  organizationVerifications,
} from '../schema/organizations.schema.js';

/** How many notifications are shown, newest first. */
const FEED_SIZE = 50;

/** The organization events that tell an organization's members about its state. */
const ORGANIZATION_EVENT_KINDS: Record<string, AccountNotificationKind> = {
  'organization.suspension_scheduled': 'ORGANIZATION_SUSPENSION_SCHEDULED',
  'organization.suspended': 'ORGANIZATION_SUSPENDED',
  'organization.suspension_cancelled': 'ORGANIZATION_SUSPENSION_CANCELLED',
  'organization.reinstated': 'ORGANIZATION_REINSTATED',
  'organization.closure_scheduled': 'ORGANIZATION_CLOSURE_SCHEDULED',
  'organization.closure_cancelled': 'ORGANIZATION_CLOSURE_CANCELLED',
  'organization.closed': 'ORGANIZATION_CLOSED',
};

type Organization = { id: string; name: string; slug: string; status: string };
type Draft = Omit<AccountNotification, 'organizationName' | 'organizationSlug' | 'occurredAt'> & { at: Date };

/**
 * The signed-in account's own notifications (2026-12-21), read from what Core already keeps rather
 * than stored apart: its applications (sent, decided), its eKYC tries, the documents it sent and
 * whether a System Admin sent them back or verified the organization, and the state of the
 * organizations it belongs to (suspension, closure). One read mark per account
 * (`system_users.account_notifications_read_at`): newer ones are unread.
 */
@Injectable()
export class AccountNotificationsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async feed(userId: string): Promise<AccountNotifications> {
    return this.db.transaction(async (tx) => {
      const [user] = await tx
        .select({ readAt: systemUsers.accountNotificationsReadAt })
        .from(systemUsers)
        .where(eq(systemUsers.id, userId));
      const applicant = sql`coalesce(${organizationChangeRequests.payload} ->> 'initialOwnerId', ${organizationChangeRequests.requestedById}::text) = ${userId}`;
      const applications = await tx
        .select({
          id: organizationChangeRequests.id,
          organizationId: organizationChangeRequests.organizationId,
          status: organizationChangeRequests.status,
          createdAt: organizationChangeRequests.createdAt,
          reviewedAt: organizationChangeRequests.reviewedAt,
          updatedAt: organizationChangeRequests.updatedAt,
        })
        .from(organizationChangeRequests)
        .where(
          and(
            eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
            or(applicant, eq(organizationChangeRequests.requestedById, userId)),
          ),
        )
        .orderBy(desc(organizationChangeRequests.createdAt))
        .limit(FEED_SIZE);
      const memberships = await tx
        .select({ organizationId: organizationMemberships.organizationId })
        .from(organizationMemberships)
        .where(and(eq(organizationMemberships.systemUserId, userId), eq(organizationMemberships.status, 'ACTIVE')));
      const member = new Set(memberships.map((row) => row.organizationId));
      const scope = [
        ...new Set([...member, ...applications.map((row) => row.organizationId).filter((id): id is string => !!id)]),
      ];

      const drafts: Draft[] = [];
      for (const application of applications) {
        if (!application.organizationId) continue;
        const base = { organizationId: application.organizationId, reason: null };
        drafts.push({
          ...base,
          id: `application-sent:${application.id}`,
          kind: 'APPLICATION_SENT',
          at: application.createdAt,
        });
        if (application.status === 'APPROVED' || application.status === 'REJECTED')
          drafts.push({
            ...base,
            id: `application-${application.status.toLowerCase()}:${application.id}`,
            kind: application.status === 'APPROVED' ? 'APPLICATION_APPROVED' : 'APPLICATION_REJECTED',
            at: application.reviewedAt ?? application.updatedAt,
          });
        if (application.status === 'CANCELLED')
          drafts.push({
            ...base,
            id: `application-cancelled:${application.id}`,
            kind: 'APPLICATION_CANCELLED',
            at: application.updatedAt,
          });
      }

      const attempts = await tx
        .select({
          id: organizationVerifications.id,
          organizationId: organizationVerifications.organizationId,
          outcome: organizationVerifications.outcome,
          createdAt: organizationVerifications.createdAt,
        })
        .from(organizationVerifications)
        .where(eq(organizationVerifications.userId, userId))
        .orderBy(desc(organizationVerifications.createdAt))
        .limit(FEED_SIZE);
      for (const attempt of attempts)
        drafts.push({
          id: `identity:${attempt.id}`,
          kind: attempt.outcome === 'PASSED' ? 'IDENTITY_PASSED' : 'IDENTITY_FAILED',
          organizationId: attempt.organizationId,
          reason: null,
          at: attempt.createdAt,
        });

      const certificates = await tx
        .select({
          id: organizationRegistrationCertificates.id,
          organizationId: organizationRegistrationCertificates.organizationId,
          createdAt: organizationRegistrationCertificates.createdAt,
          papers: organizationAuthorizationPapers.id,
        })
        .from(organizationRegistrationCertificates)
        .leftJoin(
          organizationAuthorizationPapers,
          eq(organizationAuthorizationPapers.certificateId, organizationRegistrationCertificates.id),
        )
        .where(eq(organizationRegistrationCertificates.userId, userId))
        .orderBy(desc(organizationRegistrationCertificates.createdAt))
        .limit(FEED_SIZE);
      for (const certificate of certificates)
        drafts.push({
          id: `documents-sent:${certificate.id}`,
          kind: certificate.papers ? 'AUTHORIZATION_SENT' : 'CERTIFICATE_SENT',
          organizationId: certificate.organizationId,
          reason: null,
          at: certificate.createdAt,
        });

      if (scope.length > 0) {
        // A System Admin's decision on the organization's identity: verified, or documents sent back.
        const reviews = await tx
          .select({
            id: auditLog.id,
            organizationId: auditLog.organizationId,
            action: auditLog.action,
            changes: auditLog.changes,
            occurredAt: auditLog.occurredAt,
          })
          .from(auditLog)
          .where(
            and(
              inArray(auditLog.organizationId, scope),
              inArray(auditLog.action, [
                'organization.verification_reviewed',
                'organization.verified_by_owner_identity',
              ]),
            ),
          )
          .orderBy(desc(auditLog.occurredAt))
          .limit(FEED_SIZE);
        for (const review of reviews) {
          if (!review.organizationId) continue;
          const changes = (review.changes ?? {}) as { verificationStatus?: string; reason?: string | null };
          const status =
            review.action === 'organization.verified_by_owner_identity' ? 'VERIFIED' : changes.verificationStatus;
          if (status === 'VERIFIED')
            drafts.push({
              id: `verified:${review.id}`,
              kind: 'ORGANIZATION_VERIFIED',
              organizationId: review.organizationId,
              reason: null,
              at: review.occurredAt,
            });
          else if (status === 'NOT_VERIFIED')
            drafts.push({
              id: `returned:${review.id}`,
              kind: 'DOCUMENTS_RETURNED',
              organizationId: review.organizationId,
              reason: changes.reason ?? null,
              at: review.occurredAt,
            });
        }
      }

      if (member.size > 0) {
        const events = await tx
          .select({
            id: organizationEvents.id,
            organizationId: organizationEvents.organizationId,
            type: organizationEvents.type,
            createdAt: organizationEvents.createdAt,
          })
          .from(organizationEvents)
          .where(
            and(
              inArray(organizationEvents.organizationId, [...member]),
              inArray(organizationEvents.type, Object.keys(ORGANIZATION_EVENT_KINDS)),
            ),
          )
          .orderBy(desc(organizationEvents.sequence))
          .limit(FEED_SIZE);
        for (const event of events)
          drafts.push({
            id: `organization:${event.id}`,
            kind: ORGANIZATION_EVENT_KINDS[event.type],
            organizationId: event.organizationId,
            reason: null,
            at: event.createdAt,
          });
      }

      const ids = [...new Set(drafts.map((draft) => draft.organizationId))];
      const known: Organization[] = ids.length
        ? await tx
            .select({
              id: organizations.id,
              name: organizations.name,
              slug: organizations.slug,
              status: organizations.status,
            })
            .from(organizations)
            .where(inArray(organizations.id, ids))
        : [];
      const byId = new Map(known.map((org) => [org.id, org]));
      const readAt = user?.readAt ?? null;
      const sorted = drafts
        .filter((draft) => byId.has(draft.organizationId))
        .sort((a, b) => b.at.getTime() - a.at.getTime());
      const items = sorted.slice(0, FEED_SIZE).map(({ at, ...draft }) => {
        const org = byId.get(draft.organizationId)!;
        return {
          ...draft,
          organizationName: org.name,
          // Only a member opens it (a closed one on its sealed records); a rejected one's slug was freed.
          organizationSlug: member.has(org.id) ? org.slug : null,
          occurredAt: at.toISOString(),
        };
      });
      return {
        items,
        unreadCount: sorted.filter((draft) => !readAt || draft.at > readAt).length,
        readAt: readAt?.toISOString() ?? null,
      };
    });
  }

  /** Marks every notification up to now read. */
  async markRead(userId: string, now = new Date()): Promise<{ readAt: string }> {
    await this.db.update(systemUsers).set({ accountNotificationsReadAt: now }).where(eq(systemUsers.id, userId));
    return { readAt: now.toISOString() };
  }
}
