import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, sql } from 'drizzle-orm';
import {
  ONBOARDING_FUNNEL_STEPS,
  type OnboardingCount,
  type OnboardingFunnelStep,
  type PlatformOnboardingMetrics,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { onboardingEvents } from '../schema/onboarding.schema.js';
import { requireSystemAdmin } from './console-access.js';

export type OnboardingEventStep = (typeof onboardingEvents.$inferInsert)['step'];
export interface OnboardingEvent {
  userId: string;
  step: OnboardingEventStep;
  organizationId?: string | null;
  outcome?: 'OK' | 'REFUSED' | 'ERROR';
  /** A short code, never what the person typed. */
  detail?: string | null;
  durationMs?: number | null;
}

/** A wizard page reported again within this time counts once. */
const REPEAT_WINDOW_MS = 30 * 60 * 1000;
/** The most accounts of one period the funnel reads. */
const COHORT_LIMIT = 5000;
const STUCK_LIMIT = 50;

/** One account of the period, with when it first reached each step (null: not reached). */
type CohortRow = { id: string; email: string; full_name: string } & Record<
  Lowercase<OnboardingFunnelStep>,
  Date | string | null
>;

const iso = (value: Date | string | null | undefined): string | null =>
  value === null || value === undefined ? null : new Date(value).toISOString();
const num = (value: unknown): number => Number(value ?? 0);
const ratio = (value: unknown): number | null =>
  value === null || value === undefined ? null : Math.round(Number(value) * 1000) / 1000;

/**
 * Onboarding steps that leave no other trace (`onboarding_events`), and the System Admin's monitor
 * built from them and from the applications, eKYC attempts, certificates and reviews.
 */
@Injectable()
export class OnboardingEventsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async record(event: OnboardingEvent): Promise<void> {
    await this.db.insert(onboardingEvents).values({
      userId: event.userId,
      step: event.step,
      organizationId: event.organizationId ?? null,
      outcome: event.outcome ?? 'OK',
      detail: event.detail ?? null,
      durationMs: event.durationMs ?? null,
    });
  }

  /** A wizard page reached: once per account and page in a half hour, so reloads count once. */
  async recordPage(userId: string, step: OnboardingEventStep, organizationId?: string): Promise<void> {
    const [recent] = await this.db
      .select({ id: onboardingEvents.id })
      .from(onboardingEvents)
      .where(
        and(
          eq(onboardingEvents.userId, userId),
          eq(onboardingEvents.step, step),
          gt(onboardingEvents.createdAt, new Date(Date.now() - REPEAT_WINDOW_MS)),
        ),
      )
      .limit(1);
    if (!recent) await this.record({ userId, step, organizationId });
  }

  async metrics(adminId: string, since: Date, until: Date): Promise<PlatformOnboardingMetrics> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const from = since.toISOString();
      const to = until.toISOString();
      // `column` is always one of this file's own column names; the dates are bound parameters.
      const inPeriod = (column: string) =>
        sql`${sql.raw(column)} >= ${from}::timestamptz and ${sql.raw(column)} < ${to}::timestamptz`;

      const cohort = await tx.execute<CohortRow>(sql`
        with cohort as (
          select id, email, full_name, created_at, phone_verified_at, identity_verified_at
          from system_users
          where system_role = 'SYSTEM_USER' and ${inPeriod('created_at')}
          order by created_at desc
          limit ${COHORT_LIMIT}
        ), ev as (
          select user_id, step, min(created_at) as at
          from onboarding_events
          where user_id in (select id from cohort) and outcome = 'OK'
          group by user_id, step
        )
        select c.id, c.email, c.full_name,
          c.created_at as signed_in,
          (select at from ev where ev.user_id = c.id and step = 'PHONE_CODE_SENT') as phone_code_sent,
          c.phone_verified_at as phone_verified,
          (select at from ev where ev.user_id = c.id and step = 'WIZARD_TYPE') as wizard_type,
          (select at from ev where ev.user_id = c.id and step = 'WIZARD_DETAILS') as wizard_details,
          (select at from ev where ev.user_id = c.id and step = 'DETAILS_CHECKED') as details_passed,
          (select at from ev where ev.user_id = c.id and step = 'WIZARD_REVIEW') as wizard_review,
          (select min(r.created_at) from organization_change_requests r
            where r.requested_by_id = c.id and r.request_type = 'CREATE_ORGANIZATION') as applied,
          (select at from ev where ev.user_id = c.id and step = 'VERIFY_OPENED') as verify_opened,
          (select at from ev where ev.user_id = c.id and step = 'EKYC_STARTED') as ekyc_started,
          (select min(v.created_at) from organization_verifications v where v.user_id = c.id) as ekyc_attempted,
          coalesce(
            (select min(v.created_at) from organization_verifications v
              where v.user_id = c.id and v.outcome = 'PASSED'),
            c.identity_verified_at
          ) as ekyc_passed,
          -- An organization they own, or applied for: verified, its application may still wait for a
          -- System Admin (2026-12-21).
          (select min(coalesce(o.verified_at, o.updated_at)) from organizations o
            where o.verification_status = 'VERIFIED'
              and (o.id in (select m.organization_id from organization_memberships m
                    where m.system_user_id = c.id and m.role = 'OWNER')
                or o.id in (select r.organization_id from organization_change_requests r
                    where r.requested_by_id = c.id and r.request_type = 'CREATE_ORGANIZATION'))) as verified
        from cohort c
      `);

      // A later step counts as reaching every earlier one: an account verified before the wizard
      // reported its pages still went through them.
      const reached = ONBOARDING_FUNNEL_STEPS.map(() => 0);
      const stuck: PlatformOnboardingMetrics['stuck'] = [];
      for (const row of cohort) {
        const times = ONBOARDING_FUNNEL_STEPS.map((step) => row[step.toLowerCase() as Lowercase<OnboardingFunnelStep>]);
        let last = -1;
        times.forEach((time, index) => {
          if (time) last = index;
        });
        for (let index = 0; index <= last; index++) reached[index] += 1;
        if (last < ONBOARDING_FUNNEL_STEPS.length - 1) {
          const latest = times.filter((time) => time).map((time) => new Date(time!).getTime());
          stuck.push({
            userId: row.id,
            email: row.email,
            name: row.full_name,
            lastStep: ONBOARDING_FUNNEL_STEPS[Math.max(last, 0)],
            since: new Date(Math.max(...latest)).toISOString(),
          });
        }
      }
      stuck.sort((a, b) => b.since.localeCompare(a.since));

      const counts = async (query: ReturnType<typeof sql>): Promise<OnboardingCount[]> =>
        (await tx.execute<{ reason: string; count: string }>(query)).map((row) => ({
          reason: row.reason,
          count: num(row.count),
        }));

      const detailsRefusals = await counts(sql`
        select coalesce(detail, 'other') as reason, count(*) as count from onboarding_events
        where step = 'DETAILS_CHECKED' and outcome = 'REFUSED' and ${inPeriod('created_at')}
        group by 1 order by 2 desc, 1`);

      const [attempts] = await tx.execute<Record<string, string | null>>(sql`
        select count(*) as attempts,
          count(*) filter (where outcome = 'PASSED') as passed,
          count(*) filter (where outcome = 'REVIEW') as review,
          count(*) filter (where outcome = 'FAILED') as failed
        from organization_verifications where ${inPeriod('created_at')}`);
      const [started] = await tx.execute<{ count: string }>(sql`
        select count(*) as count from onboarding_events where step = 'EKYC_STARTED' and ${inPeriod('created_at')}`);
      // Each person's attempts for one organization, in order: whether the first passed, and how
      // many it took to pass.
      const [tries] = await tx.execute<{ first_try: string | null; to_pass: string | null }>(sql`
        with numbered as (
          select organization_id, user_id, outcome,
            row_number() over (partition by organization_id, user_id order by created_at) as n
          from organization_verifications where ${inPeriod('created_at')}
        ), firsts as (
          select organization_id, user_id,
            bool_or(n = 1 and outcome = 'PASSED') as first_passed,
            min(n) filter (where outcome = 'PASSED') as pass_at
          from numbered group by organization_id, user_id
        )
        select avg(case when first_passed then 1 else 0 end) as first_try, avg(pass_at) as to_pass from firsts`);
      const reasons = await counts(sql`
        select reason, count(*) as count
        from organization_verifications, unnest(reasons) as reason
        where outcome <> 'PASSED' and ${inPeriod('created_at')}
        group by 1 order by 2 desc, 1`);
      const scores = await tx.execute<{
        outcome: 'PASSED' | 'REVIEW' | 'FAILED';
        face: string | null;
        live: string | null;
      }>(
        sql`
          select outcome, avg(face_match_score) as face, avg(live_score) as live
          from organization_verifications where ${inPeriod('created_at')}
          group by outcome order by outcome`,
      );
      const [service] = await tx.execute<Record<string, string | null>>(sql`
        select count(*) as calls,
          count(*) filter (where outcome = 'ERROR') as errors,
          avg(duration_ms) as average,
          percentile_cont(0.95) within group (order by duration_ms) as p95
        from onboarding_events where step = 'EKYC_CHECKED' and ${inPeriod('created_at')}`);

      const [waiting] = await tx.execute<{ count: string; oldest: Date | string | null }>(sql`
        select count(*) as count, min(updated_at) as oldest from organizations
        where verification_status = 'IN_REVIEW' and status <> 'ARCHIVED'`);
      const [reviews] = await tx.execute<Record<string, string | null>>(sql`
        select count(*) filter (where r.approved) as approved,
          count(*) filter (where not r.approved) as rejected,
          avg(extract(epoch from r.created_at - coalesce(v.created_at, (
            select max(c.created_at) from organization_registration_certificates c
            where c.organization_id = r.organization_id and c.created_at <= r.created_at
          ))) / 3600) as hours
        from organization_verification_reviews r
        left join organization_verifications v on v.id = r.verification_id
        where ${inPeriod('r.created_at')}`);
      const [certificates] = await tx.execute<Record<string, string>>(sql`
        select count(*) filter (where status = 'PENDING') as pending,
          count(*) filter (where status = 'ACCEPTED') as accepted,
          count(*) filter (where status = 'REJECTED') as rejected,
          count(*) filter (where status = 'REPLACED') as replaced
        from organization_registration_certificates where ${inPeriod('created_at')}`);
      const daily = await tx.execute<Record<string, string>>(sql`
        with days as (
          select generate_series(date_trunc('day', ${from}::timestamptz at time zone 'UTC'),
            date_trunc('day', (${to}::timestamptz - interval '1 millisecond') at time zone 'UTC'), interval '1 day') as day
        )
        select to_char(d.day, 'YYYY-MM-DD') as day,
          (select count(*) from system_users u where u.system_role = 'SYSTEM_USER'
            and (u.created_at at time zone 'UTC')::date = d.day::date) as signed_in,
          (select count(*) from organization_change_requests r where r.request_type = 'CREATE_ORGANIZATION'
            and (r.created_at at time zone 'UTC')::date = d.day::date) as applied,
          (select count(*) from organization_verifications v where v.outcome = 'PASSED'
            and (v.created_at at time zone 'UTC')::date = d.day::date) as ekyc_passed,
          (select count(*) from organization_verifications v where v.outcome <> 'PASSED'
            and (v.created_at at time zone 'UTC')::date = d.day::date) as ekyc_failed
        from days d order by d.day`);

      return {
        since: from,
        until: to,
        funnel: ONBOARDING_FUNNEL_STEPS.map((step, index) => ({ step, accounts: reached[index] })),
        detailsRefusals,
        ekyc: {
          started: num(started?.count),
          attempts: num(attempts?.attempts),
          passed: num(attempts?.passed),
          review: num(attempts?.review),
          failed: num(attempts?.failed),
          firstTryPassRate: ratio(tries?.first_try),
          averageAttemptsToPass: ratio(tries?.to_pass),
          reasons,
          scores: scores.map((row) => ({
            outcome: row.outcome,
            faceMatch: ratio(row.face),
            liveness: ratio(row.live),
          })),
          service: {
            calls: num(service?.calls),
            errors: num(service?.errors),
            averageMs: service?.average == null ? null : Math.round(Number(service.average)),
            p95Ms: service?.p95 == null ? null : Math.round(Number(service.p95)),
          },
        },
        reviews: {
          waiting: num(waiting?.count),
          oldestWaitingSince: iso(waiting?.oldest),
          approved: num(reviews?.approved),
          rejected: num(reviews?.rejected),
          averageHoursToDecision: reviews?.hours == null ? null : Math.round(Number(reviews.hours) * 10) / 10,
        },
        certificates: {
          pending: num(certificates?.pending),
          accepted: num(certificates?.accepted),
          rejected: num(certificates?.rejected),
          replaced: num(certificates?.replaced),
        },
        daily: daily.map((row) => ({
          day: row.day,
          signedIn: num(row.signed_in),
          applied: num(row.applied),
          ekycPassed: num(row.ekyc_passed),
          ekycFailed: num(row.ekyc_failed),
        })),
        stuck: stuck.slice(0, STUCK_LIMIT),
      };
    });
  }
}
