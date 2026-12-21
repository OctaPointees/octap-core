import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MailError } from '#infra/clients/mail/mailer.js';
import {
  emailQueueConfigured,
  open,
  OUTBOUND_EMAIL_ATTEMPTS,
  OutboundEmailsService,
  seal,
} from '#domain/mail/outbound-emails.service.js';
import { OutboundEmailWorker } from '#domain/mail/outbound-email.worker.js';
import type { OutboundEmailRow } from '#infra/db/repositories/outbound-emails.repository.js';

const KEY = Buffer.alloc(32, 9).toString('base64');

function row(parts: Partial<OutboundEmailRow> = {}): OutboundEmailRow {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    organizationId: null,
    invitationId: null,
    toAddress: 'person@example.com',
    subject: 'Hello',
    sealedText: seal('00000000-0000-4000-8000-000000000001', 'Body'),
    sealedHtml: null,
    status: 'SENDING',
    attempts: 1,
    nextAttemptAt: new Date(),
    lastError: null,
    sentAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...parts,
  };
}

describe('outbound emails', () => {
  const repository = {
    claim: vi.fn(),
    claimDue: vi.fn(),
    markSent: vi.fn(),
    markFailed: vi.fn(),
  };
  const mailer = { send: vi.fn() };
  const service = () => new OutboundEmailsService(repository as never, mailer as never);

  beforeEach(() => {
    vi.stubEnv('OUTBOUND_EMAIL_KEY', KEY);
    for (const mock of [...Object.values(repository), mailer.send]) mock.mockReset();
    repository.markFailed.mockImplementation(async (_id, _error, retryAt) => (retryAt ? 'PENDING' : 'FAILED'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('seals the text to its row: another row, or a changed byte, cannot open it', () => {
    const sealed = seal('a', 'Accept: https://business.example/?invitation=secret');
    expect(sealed).not.toContain('secret');
    expect(open('a', sealed)).toBe('Accept: https://business.example/?invitation=secret');
    expect(() => open('b', sealed)).toThrow();
    const bytes = Buffer.from(sealed, 'base64');
    bytes[bytes.length - 1] ^= 1;
    expect(() => open('a', bytes.toString('base64'))).toThrow();
  });

  it('composes a queue row with a fresh id and the text sealed to it', () => {
    const composed = service().compose(
      { to: 'person@example.com', subject: 'Hi', text: 'Body' },
      { organizationId: 'org', invitationId: 'inv' },
    );
    expect(composed).toMatchObject({ organizationId: 'org', invitationId: 'inv', toAddress: 'person@example.com' });
    expect(open(composed.id, composed.sealedText)).toBe('Body');
    expect(composed.sealedHtml).toBeNull();
  });

  it('seals the HTML apart from the text, so neither opens as the other', () => {
    const composed = service().compose(
      { to: 'person@example.com', subject: 'Hi', text: 'Body', html: '<p>Body</p>' },
      { organizationId: 'org', invitationId: 'inv' },
    );
    expect(open(`${composed.id}:html`, composed.sealedHtml!)).toBe('<p>Body</p>');
    expect(() => open(composed.id, composed.sealedHtml!)).toThrow();
  });

  it("sends a queued HTML email with OctaP's logo inside it", async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    repository.claim.mockResolvedValue(row({ sealedHtml: seal(`${id}:html`, '<p>Body</p>') }));
    mailer.send.mockResolvedValue(undefined);
    expect(await service().tryNow('id', 1000)).toBe('SENT');
    expect(mailer.send).toHaveBeenCalledWith(
      {
        to: 'person@example.com',
        subject: 'Hello',
        text: 'Body',
        html: '<p>Body</p>',
        inlineImages: [expect.objectContaining({ cid: 'octap-logo', contentType: 'image/png' })],
      },
      20_000,
    );
  });

  it('is configured with SMTP and the queue key', () => {
    for (const [name, value] of Object.entries({
      SMTP_HOST: 'h',
      SMTP_PORT: '587',
      SMTP_USER: 'u',
      SMTP_PASSWORD: 'p',
      MAIL_FROM: 'f',
    }))
      vi.stubEnv(name, value);
    expect(emailQueueConfigured()).toBe(true);
    vi.stubEnv('OUTBOUND_EMAIL_KEY', '');
    expect(emailQueueConfigured()).toBe(false);
  });

  it('sends a claimed email now and marks it sent', async () => {
    repository.claim.mockResolvedValue(row());
    mailer.send.mockResolvedValue(undefined);
    expect(await service().tryNow('id', 1000)).toBe('SENT');
    expect(mailer.send).toHaveBeenCalledWith({ to: 'person@example.com', subject: 'Hello', text: 'Body' }, 20_000);
    expect(repository.markSent).toHaveBeenCalled();
  });

  it('leaves an email it could not claim to whoever holds it', async () => {
    repository.claim.mockResolvedValue(null);
    expect(await service().tryNow('id', 1000)).toBe('PENDING');
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('answers once the wait is over, while the send goes on', async () => {
    vi.useFakeTimers();
    repository.claim.mockResolvedValue(row());
    mailer.send.mockReturnValue(new Promise(() => undefined));
    const answer = service().tryNow('id', 3000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await answer).toBe('PENDING');
    expect(repository.markSent).not.toHaveBeenCalled();
  });

  it('retries after 1, 5 and 30 minutes and 2 hours, then gives up', async () => {
    mailer.send.mockRejectedValue(new MailError('421 try later'));
    const now = Date.now();
    const waits: Array<number | null> = [];
    for (let attempts = 1; attempts <= OUTBOUND_EMAIL_ATTEMPTS; attempts++) {
      repository.claim.mockResolvedValueOnce(row({ attempts }));
      await service().tryNow('id', 1000);
      const retryAt = repository.markFailed.mock.lastCall![2] as Date | null;
      waits.push(retryAt ? Math.round((retryAt.getTime() - now) / 60_000) : null);
    }
    expect(waits).toEqual([1, 5, 30, 120, null]);
    expect(repository.markFailed.mock.lastCall![1]).toBe('421 try later');
  });

  it('counts a row with nothing left to send as a failed try, and survives a failed record', async () => {
    repository.claim.mockResolvedValue(row({ sealedText: null }));
    repository.markFailed.mockRejectedValue(new Error('db down'));
    expect(await service().tryNow('id', 1000)).toBe('SENDING');
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('sends what is due and counts what went out', async () => {
    repository.claimDue.mockResolvedValue([row(), row({ id: '00000000-0000-4000-8000-000000000002' })]);
    mailer.send.mockResolvedValue(undefined);
    // The second row's text was sealed to the first id, so it can't be opened: one fails.
    expect(await service().sendDue(new Date(), 10)).toBe(1);
    const [, staleBefore, limit] = repository.claimDue.mock.lastCall!;
    expect(limit).toBe(10);
    expect(Date.now() - (staleBefore as Date).getTime()).toBeGreaterThanOrEqual(5 * 60_000 - 1000);
  });

  describe('worker', () => {
    it('does nothing until email is set up', () => {
      const worker = new OutboundEmailWorker(service());
      worker.onModuleInit();
      worker.onModuleDestroy();
      expect(repository.claimDue).not.toHaveBeenCalled();
    });

    it('polls on an interval once set up, one pass at a time', async () => {
      for (const [name, value] of Object.entries({
        SMTP_HOST: 'h',
        SMTP_PORT: '587',
        SMTP_USER: 'u',
        SMTP_PASSWORD: 'p',
        MAIL_FROM: 'f',
      }))
        vi.stubEnv(name, value);
      vi.useFakeTimers();
      let release: (rows: OutboundEmailRow[]) => void = () => undefined;
      repository.claimDue.mockReturnValue(new Promise((resolve) => (release = resolve)));
      const worker = new OutboundEmailWorker(service());
      worker.onModuleInit();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await worker.pollOnce()).toBe(0); // the interval's pass is still running
      release([]);
      worker.onModuleDestroy();
      expect(repository.claimDue).toHaveBeenCalledTimes(1);
    });

    it('logs a failed pass and goes on', async () => {
      repository.claimDue.mockRejectedValue(new Error('db down'));
      expect(await new OutboundEmailWorker(service()).pollOnce()).toBe(0);
    });
  });
});
