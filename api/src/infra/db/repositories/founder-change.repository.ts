import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import {
  VERIFICATION_ATTEMPTS,
  type FounderAuthorization,
  type FounderChange,
  type FounderChangePerson,
  type FounderChangeState,
  type PersonVerification,
  type VerificationOutcome,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { founderChangeDocuments, personVerifications } from '../schema/founder-change.schema.js';
import { OrganizationIdentityCipher } from '../organization-identity.cipher.js';
import { IdentityFileStore } from '#infra/clients/identity-files/identity-file-store.js';
import { recordAudit } from './audit.repository.js';
import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleValidationError,
  requireSystemAdmin,
} from './console-access.js';
import { organizationsOfAccount, requireNationalIdFree } from './onboarding-rules.js';
import { authorizationDatesProblem, authorizedUntil } from './authorization-letter.js';
import { accountName, followFounder } from './organization-verifications.repository.js';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type ChangeRequest = typeof organizationChangeRequests.$inferSelect;

/** Where a founder change's file is kept in the identity-files bucket. */
export const founderChangeDocumentKey = (documentId: string) => `founder-change/${documentId}`;

/**
 * What a founder change keeps in its `TRANSFER_OWNERSHIP` request's payload. `version: 2` tells it
 * from a transfer of ownership asked for before founders existed, which can only be rejected.
 */
export interface FounderChangePayload {
  version: 2;
  targetUserId: string;
  targetEmail: string;
  targetName: string | null;
  previousFounderId: string | null;
  requestedByFounder: boolean;
  /** The organization's status when asked: approval needs it unchanged (`GovernanceRepository.decide`). */
  expectedStatus: string;
  requestedReason: string;
  organizationType: string | null;
  documents: { id: string; mimetype: string; size: number }[];
  objection?: { reason: string; at: string };
  approvedAt?: string;
  appliedAt?: string;
  /** A company's, set at approval: the new founder's letter, or null when they are the legal representative. */
  authorization?: FounderAuthorization | null;
}

export const isFounderChange = (payload: unknown): payload is FounderChangePayload =>
  !!payload && typeof payload === 'object' && (payload as { version?: unknown }).version === 2;

/** A founder change still going: waiting for a System Admin, or approved and waiting for eKYC. */
const OPEN = sql`(${organizationChangeRequests.status} = 'PENDING' or (${organizationChangeRequests.status} = 'APPROVED' and ${organizationChangeRequests.payload}->>'appliedAt' is null))`;
const FOUNDER_CHANGE = and(
  eq(organizationChangeRequests.requestType, 'TRANSFER_OWNERSHIP'),
  sql`${organizationChangeRequests.payload}->>'version' = '2'`,
);

function stateOf(request: ChangeRequest, payload: FounderChangePayload): FounderChangeState {
  if (request.status === 'APPROVED') return payload.appliedAt ? 'APPLIED' : 'AWAITING_VERIFICATION';
  return request.status;
}

/** A file sent with the request, as uploaded and checked. */
export interface FounderChangeFile {
  mimetype: string;
  data: Buffer;
}

/** One person eKYC attempt, as Core keeps it. */
export interface PersonVerificationRecord {
  challengeId: string;
  outcome: VerificationOutcome;
  reasons: string[];
  cardName: string | null;
  faceMatchScore: number | null;
  liveScore: number | null;
}

/**
 * Changing an organization's founder (`organizations.founding_owner_id`), the Owner who alone changes
 * another Owner's access. Ownership itself isn't handed over: an organization may have several
 * Owners, and the new founder is one already. A System Admin checks the documents by hand, as for a
 * company's verification, and the change applies once they approve and the new founder is a verified
 * person (eKYC), in either order. With it, the person's own eKYC check (`person_verifications`).
 */
@Injectable()
export class FounderChangeRepository {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    private readonly cipher: OrganizationIdentityCipher,
    private readonly files: IdentityFileStore,
  ) {}

  private async store(key: string, sealed: Buffer): Promise<{ inline: Buffer | null; key: string | null }> {
    if (!this.files.configured) return { inline: sealed, key: null };
    await this.files.put(key, sealed);
    return { inline: null, key };
  }

  /** Deletes objects from the bucket after their rows let go of them; a failure leaves them to its lifecycle rule. */
  async discard(keys: (string | null)[]) {
    const present = keys.filter((key): key is string => !!key);
    if (present.length === 0 || !this.files.configured) return;
    try {
      await this.files.delete(present);
    } catch {
      // Nothing points at them any more.
    }
  }

  /** The caller's active Owner membership and the organization, locked. */
  private async owner(tx: Tx, userId: string, organizationId: string) {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for('update');
    const [membership] = await tx
      .select({ id: organizationMemberships.id })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.organizationId, organizationId),
          eq(organizationMemberships.systemUserId, userId),
          eq(organizationMemberships.status, 'ACTIVE'),
          eq(organizationMemberships.role, 'OWNER'),
        ),
      );
    if (!org || org.status !== 'ACTIVE' || !membership) throw new ConsoleAccessError();
    return org;
  }

  private async isActiveOwner(tx: Tx, userId: string, organizationId: string) {
    const [row] = await tx
      .select({ id: organizationMemberships.id })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.organizationId, organizationId),
          eq(organizationMemberships.systemUserId, userId),
          eq(organizationMemberships.status, 'ACTIVE'),
          eq(organizationMemberships.role, 'OWNER'),
        ),
      );
    return !!row;
  }

  private async person(tx: Tx, userId: string | null): Promise<FounderChangePerson | null> {
    if (!userId) return null;
    const [row] = await tx
      .select({ id: systemUsers.id, email: systemUsers.email, fullName: systemUsers.fullName })
      .from(systemUsers)
      .where(eq(systemUsers.id, userId));
    return row ?? null;
  }

  private async verified(tx: Tx, userId: string) {
    const [row] = await tx
      .select({ at: systemUsers.identityVerifiedAt })
      .from(systemUsers)
      .where(eq(systemUsers.id, userId));
    return !!row?.at;
  }

  private async openRequest(tx: Tx, organizationId: string) {
    const [row] = await tx
      .select()
      .from(organizationChangeRequests)
      .where(and(eq(organizationChangeRequests.organizationId, organizationId), FOUNDER_CHANGE, OPEN))
      .orderBy(desc(organizationChangeRequests.createdAt))
      .limit(1)
      .for('update');
    return row ?? null;
  }

  private async view(tx: Tx, request: ChangeRequest): Promise<FounderChange> {
    const payload = request.payload as FounderChangePayload;
    const documents = await tx
      .select()
      .from(founderChangeDocuments)
      .where(eq(founderChangeDocuments.changeRequestId, request.id))
      .orderBy(founderChangeDocuments.createdAt);
    const requestedBy = await this.person(tx, request.requestedById);
    const newFounder = await this.person(tx, payload.targetUserId);
    return {
      id: request.id,
      state: stateOf(request, payload),
      requestedBy: requestedBy!,
      previousFounder: await this.person(tx, payload.previousFounderId),
      newFounder: newFounder ?? { id: payload.targetUserId, email: payload.targetEmail, fullName: payload.targetName },
      requestedByFounder: payload.requestedByFounder,
      reason: payload.requestedReason,
      objection: payload.objection ?? null,
      newFounderVerified: await this.verified(tx, payload.targetUserId),
      documents: documents.map((row) => ({
        id: row.id,
        mimetype: row.mimetype,
        size: row.size,
        available: !row.fileDeletedAt,
      })),
      reviewReason: request.status === 'PENDING' ? null : request.reason,
      createdAt: request.createdAt.toISOString(),
      decidedAt: request.reviewedAt?.toISOString() ?? null,
      appliedAt: payload.appliedAt ?? null,
    };
  }

  /** Lets go of a request's files: the rows keep what they were, the bytes go. Returns the bucket keys. */
  private async dropFiles(tx: Tx, requestId: string, now: Date): Promise<(string | null)[]> {
    const dropped = await tx
      .update(founderChangeDocuments)
      .set({ fileEncrypted: null, fileKey: null, fileDeletedAt: now })
      .where(and(eq(founderChangeDocuments.changeRequestId, requestId), isNull(founderChangeDocuments.fileDeletedAt)))
      .returning({ id: founderChangeDocuments.id });
    return dropped.map((row) => founderChangeDocumentKey(row.id));
  }

  /** The organization's newest founder change, or null. Owners only. */
  async current(userId: string, organizationId: string): Promise<FounderChange | null> {
    return this.db.transaction(async (tx) => {
      await this.owner(tx, userId, organizationId);
      const [request] = await tx
        .select()
        .from(organizationChangeRequests)
        .where(and(eq(organizationChangeRequests.organizationId, organizationId), FOUNDER_CHANGE))
        .orderBy(desc(organizationChangeRequests.createdAt))
        .limit(1);
      return request ? this.view(tx, request) : null;
    });
  }

  /**
   * Asks a System Admin to make another active Owner the founder, with the documents that show why.
   * The founder asks for any other Owner; another Owner asks when the founder can't, for themself or
   * for someone else, and the founder may then object. One at a time per organization.
   */
  async request(
    userId: string,
    organizationId: string,
    input: { targetUserId: string; reason: string; files: FounderChangeFile[] },
    now = new Date(),
  ): Promise<FounderChange> {
    const stored: string[] = [];
    try {
      return await this.db.transaction(async (tx) => {
        const org = await this.owner(tx, userId, organizationId);
        if (input.targetUserId === org.foundingOwnerId)
          throw new ConsoleValidationError('This person is the founder already');
        if (!(await this.isActiveOwner(tx, input.targetUserId, organizationId)))
          throw new ConsoleValidationError(
            'The new founder must be an active Owner of this organization: make them one first',
          );
        if (await this.openRequest(tx, organizationId))
          throw new ConsoleConflictError(
            'A founder change is already waiting: cancel it first, or wait for its decision',
          );
        const target = (await this.person(tx, input.targetUserId))!;
        const id = randomUUID();
        const documents = input.files.map((file) => ({
          id: randomUUID(),
          mimetype: file.mimetype,
          size: file.data.length,
        }));
        const payload: FounderChangePayload = {
          version: 2,
          targetUserId: target.id,
          targetEmail: target.email,
          targetName: target.fullName,
          previousFounderId: org.foundingOwnerId,
          requestedByFounder: userId === org.foundingOwnerId,
          expectedStatus: org.status,
          requestedReason: input.reason,
          organizationType: org.organizationType,
          documents,
        };
        const [request] = await tx
          .insert(organizationChangeRequests)
          .values({
            id,
            organizationId,
            requestedById: userId,
            requestType: 'TRANSFER_OWNERSHIP',
            payload,
            reason: input.reason,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        for (const [index, file] of input.files.entries()) {
          const document = documents[index];
          const sealed = await this.store(
            founderChangeDocumentKey(document.id),
            this.cipher.sealEvidence(file.data, document.id),
          );
          if (sealed.key) stored.push(sealed.key);
          await tx.insert(founderChangeDocuments).values({
            id: document.id,
            changeRequestId: id,
            organizationId,
            uploadedById: userId,
            mimetype: file.mimetype,
            size: file.data.length,
            fileEncrypted: sealed.inline,
            fileKey: sealed.key,
            createdAt: now,
          });
        }
        await recordAudit(tx, {
          organizationId,
          action: 'founder_change.requested',
          targetType: 'organization_change_request',
          targetId: id,
          changes: { from: org.foundingOwnerId, to: target.id, documents: documents.length },
        });
        return this.view(tx, request);
      });
    } catch (error) {
      await this.discard(stored);
      throw error;
    }
  }

  /**
   * The founder objects to a change another Owner asked for, while a System Admin hasn't decided:
   * the reason is shown to the System Admin. A new objection replaces the last one.
   */
  async object(userId: string, organizationId: string, reason: string, now = new Date()): Promise<FounderChange> {
    return this.db.transaction(async (tx) => {
      const org = await this.owner(tx, userId, organizationId);
      if (userId !== org.foundingOwnerId) throw new ConsoleAccessError();
      const request = await this.openRequest(tx, organizationId);
      if (!request) throw new ConsoleNotFoundError('No founder change is waiting');
      const payload = request.payload as FounderChangePayload;
      if (request.status !== 'PENDING')
        throw new ConsoleConflictError('A System Admin has decided already: cancel the change instead');
      if (payload.requestedByFounder) throw new ConsoleConflictError('You asked for this change: cancel it instead');
      const objection = { reason, at: now.toISOString() };
      const [updated] = await tx
        .update(organizationChangeRequests)
        .set({ payload: { ...payload, objection }, updatedAt: now })
        .where(eq(organizationChangeRequests.id, request.id))
        .returning();
      await recordAudit(tx, {
        organizationId,
        action: 'founder_change.objected',
        targetType: 'organization_change_request',
        targetId: request.id,
        changes: { reason },
      });
      return this.view(tx, updated);
    });
  }

  /** The Owner who asked, or the founder, calls off a founder change that hasn't applied. */
  async cancel(userId: string, organizationId: string, now = new Date()): Promise<FounderChange> {
    const keys: (string | null)[] = [];
    const result = await this.db.transaction(async (tx) => {
      const org = await this.owner(tx, userId, organizationId);
      const request = await this.openRequest(tx, organizationId);
      if (!request) throw new ConsoleNotFoundError('No founder change is waiting');
      if (userId !== request.requestedById && userId !== org.foundingOwnerId) throw new ConsoleAccessError();
      const [updated] = await tx
        .update(organizationChangeRequests)
        .set({ status: 'CANCELLED', updatedAt: now })
        .where(eq(organizationChangeRequests.id, request.id))
        .returning();
      keys.push(...(await this.dropFiles(tx, request.id, now)));
      await recordAudit(tx, {
        organizationId,
        action: 'founder_change.cancelled',
        targetType: 'organization_change_request',
        targetId: request.id,
        changes: {},
      });
      return this.view(tx, updated);
    });
    await this.discard(keys);
    return result;
  }

  /** One file of a founder change, for a System Admin; each look is audited. */
  async document(adminId: string, requestId: string, documentId: string): Promise<{ mimetype: string; data: Buffer }> {
    const row = await this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [document] = await tx
        .select()
        .from(founderChangeDocuments)
        .where(and(eq(founderChangeDocuments.id, documentId), eq(founderChangeDocuments.changeRequestId, requestId)));
      if (!document) throw new ConsoleNotFoundError('Document not found');
      if (document.fileDeletedAt)
        throw new ConsoleNotFoundError('The file was deleted: it is kept only until the founder change ends');
      await recordAudit(tx, {
        organizationId: document.organizationId,
        action: 'platform.founder_change_document.read',
        targetType: 'founder_change_document',
        targetId: document.id,
        changes: {},
      });
      return document;
    });
    const sealed: Buffer | null = row.fileEncrypted ?? (row.fileKey ? await this.files.get(row.fileKey) : null);
    if (!sealed) throw new ConsoleNotFoundError('The file was deleted');
    return { mimetype: row.mimetype, data: this.cipher.openEvidence(sealed, row.id) };
  }

  /**
   * A System Admin's decision on a founder change, on `GovernanceRepository.decide`'s transaction
   * (request and organization locked). Approval needs the new founder still an active Owner, and
   * applies at once when they are a verified person; otherwise it waits for their eKYC. Returns the
   * bucket keys to delete once committed.
   */
  async decided(
    tx: Tx,
    request: ChangeRequest,
    approve: boolean,
    now: Date,
    authorization?: FounderAuthorization | null,
  ): Promise<(string | null)[]> {
    const payload = request.payload as FounderChangePayload;
    if (!approve) return this.dropFiles(tx, request.id, now);
    const organizationId = request.organizationId!;
    if (!(await this.isActiveOwner(tx, payload.targetUserId, organizationId)))
      throw new ConsoleConflictError(
        'The new founder is no longer an active Owner of this organization: reject this request',
      );
    const [org] = await tx
      .select({ foundingOwnerId: organizations.foundingOwnerId, organizationType: organizations.organizationType })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    if (org?.foundingOwnerId === payload.targetUserId)
      throw new ConsoleConflictError('This person is the founder already: reject this request');
    const company = org?.organizationType === 'COMPANY';
    if (company && authorization === undefined)
      throw new ConsoleValidationError(
        'Say what the documents show: the dates of the new founder’s authorization letter, or null when they are the legal representative',
      );
    if (!company && authorization)
      throw new ConsoleValidationError('Only a company’s founder acts under an authorization letter');
    if (authorization) {
      // Its age counts from when it was sent, so a request that waited for review isn't refused for it.
      const problem = authorizationDatesProblem(authorization.signedOn, authorization.expiresOn, request.createdAt);
      if (problem) throw new ConsoleValidationError(problem);
      if (authorizedUntil(authorization.expiresOn).getTime() <= now.getTime())
        throw new ConsoleConflictError('The authorization letter has expired: reject this request');
    }
    const approved: FounderChangePayload = {
      ...payload,
      approvedAt: now.toISOString(),
      ...(company ? { authorization: authorization ?? null } : {}),
    };
    await tx
      .update(organizationChangeRequests)
      .set({ payload: approved })
      .where(eq(organizationChangeRequests.id, request.id));
    if (!(await this.verified(tx, payload.targetUserId))) return [];
    return this.apply(tx, { ...request, payload: approved }, now);
  }

  /**
   * Makes the new founder the founder: the request is approved and they are a verified person. The
   * old founder stays an Owner. The documents' files go: the decision rests on the audit log now. A
   * company's authorization follows: the old founder's letter ends, and the new one's counts instead.
   */
  private async apply(tx: Tx, request: ChangeRequest, now: Date): Promise<(string | null)[]> {
    const payload = request.payload as FounderChangePayload;
    const organizationId = request.organizationId!;
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for('update');
    if (!(await this.isActiveOwner(tx, payload.targetUserId, organizationId))) return [];
    await tx
      .update(organizations)
      .set({ foundingOwnerId: payload.targetUserId, updatedAt: now })
      .where(eq(organizations.id, organizationId));
    await tx
      .update(organizationChangeRequests)
      .set({ payload: { ...payload, appliedAt: now.toISOString() }, updatedAt: now })
      .where(eq(organizationChangeRequests.id, request.id));
    // An unverified company has no authorization to move: the new founder verifies it.
    const until =
      payload.authorization && org?.verificationStatus === 'VERIFIED'
        ? authorizedUntil(payload.authorization.expiresOn)
        : null;
    const letters = org?.organizationType === 'COMPANY' ? await followFounder(tx, org, until, now) : [];
    await recordAudit(tx, {
      organizationId,
      action: 'organization.founder_changed',
      targetType: 'system_user',
      targetId: payload.targetUserId,
      changes: {
        founder: { from: org?.foundingOwnerId ?? null, to: payload.targetUserId },
        changeRequestId: request.id,
        ...(org?.organizationType === 'COMPANY'
          ? { authorizedUntil: { from: org.authorizedUntil?.toISOString() ?? null, to: until?.toISOString() ?? null } }
          : {}),
      },
    });
    return [...letters, ...(await this.dropFiles(tx, request.id, now))];
  }

  // The person's own eKYC check.

  private async attempts(tx: Tx, userId: string) {
    return tx
      .select()
      .from(personVerifications)
      .where(eq(personVerifications.userId, userId))
      .orderBy(desc(personVerifications.createdAt));
  }

  private async personView(tx: Tx, userId: string): Promise<Omit<PersonVerification, 'reviewEmail'>> {
    const [user] = await tx
      .select({
        verifiedAt: systemUsers.identityVerifiedAt,
        fullName: systemUsers.identityFullName,
        last4: systemUsers.identityNationalIdLast4,
      })
      .from(systemUsers)
      .where(eq(systemUsers.id, userId));
    const attempts = await this.attempts(tx, userId);
    const failed = attempts.filter((row) => row.outcome !== 'PASSED').length;
    const last = attempts[0];
    return {
      verified: !!user?.verifiedAt,
      fullName: user?.verifiedAt ? user.fullName : null,
      nationalIdLast4: user?.verifiedAt ? user.last4 : null,
      attemptsLeft: user?.verifiedAt ? 0 : Math.max(0, VERIFICATION_ATTEMPTS - failed),
      lastAttempt: last
        ? { outcome: last.outcome, reasons: last.reasons, createdAt: last.createdAt.toISOString() }
        : null,
    };
  }

  personState(userId: string): Promise<Omit<PersonVerification, 'reviewEmail'>> {
    return this.db.transaction((tx) => this.personView(tx, userId));
  }

  /**
   * Whether the person may try eKYC now: not verified yet, attempts left, and a CCCD that no other
   * account has. Run before the challenge is spent, so a refusal doesn't use it up.
   */
  async beginPerson(userId: string, nationalId?: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const view = await this.personView(tx, userId);
      if (view.verified) throw new ConsoleConflictError('Your identity is verified already');
      if (view.attemptsLeft === 0)
        throw new ConsoleConflictError('No verification attempts are left: email your documents for a review by hand');
      if (nationalId) await this.requireFree(tx, userId, nationalId);
    });
  }

  private async requireFree(tx: Tx, userId: string, nationalId: string) {
    const lookup = this.cipher.lookup(nationalId);
    const [other] = await tx
      .select({ id: systemUsers.id })
      .from(systemUsers)
      .where(and(eq(systemUsers.identityNationalIdLookup, lookup), ne(systemUsers.id, userId)));
    if (other) throw new ConsoleConflictError('This CCCD belongs to another account');
    await requireNationalIdFree(tx, await organizationsOfAccount(tx, userId), [userId], lookup);
    return lookup;
  }

  /**
   * Stores one attempt. A pass makes the account a verified person (the CCCD it proved and the name on
   * the card) and applies every founder change approved for them and waiting for it.
   */
  async recordPerson(
    userId: string,
    attempt: PersonVerificationRecord,
    nationalId: string,
    consentVersion: string,
    now = new Date(),
  ): Promise<Omit<PersonVerification, 'reviewEmail'>> {
    const keys: (string | null)[] = [];
    const result = await this.db.transaction(async (tx) => {
      const [user] = await tx
        .select({ verifiedAt: systemUsers.identityVerifiedAt })
        .from(systemUsers)
        .where(eq(systemUsers.id, userId))
        .for('update');
      if (user?.verifiedAt) throw new ConsoleConflictError('Your identity is verified already');
      const [row] = await tx
        .insert(personVerifications)
        .values({
          userId,
          challengeId: attempt.challengeId,
          outcome: attempt.outcome,
          reasons: attempt.reasons,
          nationalIdLast4: nationalId.slice(-4),
          cardName: attempt.cardName,
          faceMatchScore: attempt.faceMatchScore,
          liveScore: attempt.liveScore,
          consentVersion,
          createdAt: now,
        })
        .onConflictDoNothing({ target: personVerifications.challengeId })
        .returning();
      if (!row) throw new ConsoleConflictError('This liveness check was already used; start a new one');
      if (attempt.outcome !== 'PASSED') return this.personView(tx, userId);
      const lookup = await this.requireFree(tx, userId, nationalId);
      const cardName = attempt.cardName?.trim() ? accountName(attempt.cardName) : null;
      await tx
        .update(systemUsers)
        .set({
          ...(cardName ?? {}),
          identityVerifiedAt: now,
          identityFullName: attempt.cardName,
          identityNationalIdEncrypted: this.cipher.encrypt(nationalId, userId),
          identityNationalIdLast4: nationalId.slice(-4),
          identityNationalIdLookup: lookup,
          updatedAt: now,
        })
        .where(eq(systemUsers.id, userId));
      const waiting = await tx
        .select()
        .from(organizationChangeRequests)
        .where(
          and(
            FOUNDER_CHANGE,
            eq(organizationChangeRequests.status, 'APPROVED'),
            sql`${organizationChangeRequests.payload}->>'appliedAt' is null`,
            sql`${organizationChangeRequests.payload}->>'targetUserId' = ${userId}`,
          ),
        )
        .for('update');
      for (const request of waiting) keys.push(...(await this.apply(tx, request, now)));
      return this.personView(tx, userId);
    });
    await this.discard(keys);
    return result;
  }
}
