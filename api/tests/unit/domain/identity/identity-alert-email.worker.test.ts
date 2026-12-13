import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  alertEmailText,
  identityAlertRecipients,
  IdentityAlertEmailWorker,
  overdueEmailText,
} from '#domain/identity/identity-alert-email.worker.js';
import type { IdentityAlertsRepository } from '#infra/db/repositories/identity-alerts.repository.js';
import type { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';

const NOW = new Date('2026-12-13T12:00:00Z');
const alert = (parts: Record<string, unknown> = {}) => ({
  id: 'alert-1',
  kind: 'MANY_READS' as const,
  detail: { reads: 31, minutes: 60 },
  createdAt: NOW,
  actorEmail: 'admin@octap.example',
  organizationName: null,
  ...parts,
});

function configure(recipients = 'ops@octap.example, sec@octap.example') {
  vi.stubEnv('IDENTITY_ALERT_EMAIL', recipients);
  vi.stubEnv('SMTP_HOST', 'smtp.example');
  vi.stubEnv('SMTP_PORT', '587');
  vi.stubEnv('SMTP_USER', 'octap@example.com');
  vi.stubEnv('SMTP_PASSWORD', 'secret');
  vi.stubEnv('MAIL_FROM', 'OctaP <octap@example.com>');
  vi.stubEnv('OUTBOUND_EMAIL_KEY', Buffer.alloc(32, 9).toString('base64'));
}

function worker(repo: Partial<Record<keyof IdentityAlertsRepository, ReturnType<typeof vi.fn>>>) {
  const emails = {
    compose: vi.fn((email: { to: string; subject: string }) => ({ id: email.to, ...email })),
  } as unknown as OutboundEmailsService;
  const alerts = {
    unemailed: vi.fn().mockResolvedValue([]),
    overdue: vi.fn().mockResolvedValue({ photos: 0, certificates: 0, since: null }),
    queueAlertEmails: vi.fn().mockResolvedValue(1),
    queueEmails: vi.fn().mockResolvedValue(undefined),
    ...repo,
  };
  return { alerts, emails, worker: new IdentityAlertEmailWorker(alerts as never, emails) };
}

afterEach(() => vi.unstubAllEnvs());

describe('identity alert emails', () => {
  it('reads the recipients, ignoring blanks and non-addresses', () => {
    vi.stubEnv('IDENTITY_ALERT_EMAIL', ' a@x.vn, ,nope, b@y.vn ');
    expect(identityAlertRecipients()).toEqual(['a@x.vn', 'b@y.vn']);
    vi.stubEnv('IDENTITY_ALERT_EMAIL', '');
    expect(identityAlertRecipients()).toEqual([]);
  });

  it('says what happened, who and where, and never more', () => {
    const many = alertEmailText(alert());
    expect(many.subject).toContain('many looks');
    expect(many.text).toContain('admin@octap.example looked at identity files 31 times within 60 minutes');
    const outside = alertEmailText(
      alert({
        kind: 'READ_OUTSIDE_REVIEW',
        detail: { file: 'certificate' },
        organizationName: 'Thread & Co',
        actorEmail: null,
      }),
    );
    expect(outside.subject).toContain('outside a review');
    expect(outside.text).toContain(
      'an unknown account looked at the registration certificate of an organization (Thread & Co)',
    );
    expect(alertEmailText(alert({ kind: 'READ_OUTSIDE_REVIEW', detail: {} })).text).toContain('eKYC photos');
    expect(alertEmailText(alert({ detail: null })).text).toContain('many times within 60 minutes');
    expect(overdueEmailText({ photos: 2, certificates: 1, since: NOW }).text).toContain(
      '2 sets of eKYC photos and 1 certificate files should have been deleted since 2026-12-13',
    );
    expect(overdueEmailText({ photos: 0, certificates: 1, since: null }).text).not.toContain('since');
  });

  it('does nothing without recipients or without email delivery', async () => {
    const { worker: idle, alerts } = worker({});
    expect(await idle.pollOnce(NOW)).toBe(0);
    vi.stubEnv('IDENTITY_ALERT_EMAIL', 'ops@octap.example');
    expect(await idle.pollOnce(NOW)).toBe(0);
    expect(alerts.unemailed).not.toHaveBeenCalled();
    idle.onModuleInit();
    idle.onModuleDestroy();
  });

  it('emails each new alert to every recipient once, and marks them in the same step', async () => {
    configure();
    const { worker: w, alerts } = worker({
      unemailed: vi.fn().mockResolvedValue([alert(), alert({ id: 'alert-2', kind: 'READ_OUTSIDE_REVIEW' })]),
    });
    expect(await w.pollOnce(NOW)).toBe(4);
    expect(alerts.queueAlertEmails).toHaveBeenCalledWith(
      ['alert-1', 'alert-2'],
      expect.arrayContaining([expect.objectContaining({ to: 'sec@octap.example' })]),
      NOW,
    );
    expect((alerts.queueAlertEmails.mock.calls[0] as unknown[])[1]).toHaveLength(4);
    expect(alerts.queueEmails).not.toHaveBeenCalled();
    w.onModuleInit();
    w.onModuleDestroy();
  });

  it('reminds about files past their retention at most once a day', async () => {
    configure('ops@octap.example');
    const { worker: w, alerts } = worker({
      overdue: vi.fn().mockResolvedValue({ photos: 1, certificates: 0, since: NOW }),
    });
    expect(await w.pollOnce(NOW)).toBe(1);
    expect(await w.pollOnce(new Date(NOW.getTime() + 3_600_000))).toBe(0);
    expect(await w.pollOnce(new Date(NOW.getTime() + 25 * 3_600_000))).toBe(1);
    expect(alerts.queueEmails).toHaveBeenCalledTimes(2);
  });

  it('logs a failure and tries again on the next pass', async () => {
    configure();
    const { worker: w } = worker({ unemailed: vi.fn().mockRejectedValue(new Error('database down')) });
    expect(await w.pollOnce(NOW)).toBe(0);
    const { worker: w2 } = worker({ unemailed: vi.fn().mockRejectedValue('plain') });
    expect(await w2.pollOnce(NOW)).toBe(0);
  });
});
