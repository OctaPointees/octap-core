import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyWebhookSignature } from '@octap/sdk';
import { MAX_DELIVERY_ATTEMPTS, WebhookDeliveryProcessor } from '#domain/webhooks/webhook-delivery.processor.js';
import { generateWebhookSecret, signWebhookPayload } from '#domain/webhooks/webhook-signing.util.js';
import type { WebhookDeliveryWithEvent, WebhooksRepository } from '#infra/db/repositories/webhooks.repository.js';
import { stub } from '../../../helpers/stub.js';

const NOW = new Date('2026-12-06T10:00:00Z');
const HOUR = 3600_000;

const activeEndpoint = (secret = generateWebhookSecret(), extra: Record<string, unknown> = {}) => ({
  id: 'ep-1',
  url: 'https://merchant.example/hooks',
  secret,
  status: 'ACTIVE',
  previousSecret: null,
  previousSecretExpiresAt: null,
  ...extra,
});

const delivery = (attemptCount = 1): WebhookDeliveryWithEvent =>
  ({
    id: 'dlv-1',
    organizationId: 'org-1',
    eventId: 'evt-1',
    endpointId: 'ep-1',
    eventType: 'credits.earned',
    payload: { a: 1 },
    eventSequence: 42,
    occurredAt: new Date('2026-12-06T09:59:00Z'),
    attemptCount,
  }) as WebhookDeliveryWithEvent;

const response = (status: number, body = '') => new Response(body || null, { status });

/** A repository stub that keeps attempts and counts failures, with what a test adds. */
function repo(extra: Partial<Record<keyof WebhooksRepository, unknown>> = {}) {
  const recordAttempt = vi.fn(async () => {});
  const recordEndpointFailure = vi.fn(async () => false);
  return {
    recordAttempt,
    recordEndpointFailure,
    repo: stub<WebhooksRepository>({
      findEndpointById: async () => activeEndpoint(),
      recordAttempt,
      recordEndpointFailure,
      ...extra,
    }),
  };
}

describe('WebhookDeliveryProcessor', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends the event with its time, sequence, organization and version, signed both ways', async () => {
    const secret = generateWebhookSecret();
    const markDelivered = vi.fn(async () => {});
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => response(200, 'ok'));
    vi.stubGlobal('fetch', fetchMock);
    const { repo: r, recordAttempt } = repo({ findEndpointById: async () => activeEndpoint(secret), markDelivered });

    await new WebhookDeliveryProcessor(r).process(delivery(), NOW);

    const [url, init] = fetchMock.mock.calls[0];
    const headers = init.headers as Record<string, string>;
    const body = init.body as string;
    expect(url).toBe('https://merchant.example/hooks');
    expect(JSON.parse(body)).toEqual({
      id: 'evt-1',
      type: 'credits.earned',
      data: { a: 1 },
      occurredAt: '2026-12-06T09:59:00.000Z',
      sequence: 42,
      organizationId: 'org-1',
      apiVersion: '2026-12-06',
    });
    expect(headers['x-octap-timestamp']).toBe(String(NOW.getTime() / 1000));
    expect(headers['x-octap-webhook-signature']).toBe(
      `t=${NOW.getTime() / 1000},v1=${signWebhookPayload(`${NOW.getTime() / 1000}.${body}`, secret)}`,
    );
    expect(verifyWebhookSignature(body, headers['x-octap-webhook-signature'], secret, { now: NOW })).toBe(true);
    // The older header, for one release: the body alone.
    expect(headers['x-octap-signature']).toBe(signWebhookPayload(body, secret));
    expect(headers['x-octap-event-id']).toBe('evt-1');
    expect(markDelivered).toHaveBeenCalledWith('dlv-1', 200);
    expect(recordAttempt).toHaveBeenCalledWith('dlv-1', {
      attemptNumber: 1,
      attemptedAt: NOW,
      responseStatus: 200,
      durationMs: expect.any(Number),
      responseBody: 'ok',
      error: null,
    });
  });

  it('signs with the secret before a rotation too, until it lapses', async () => {
    const [current, previous] = [generateWebhookSecret(), generateWebhookSecret()];
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => response(204));
    vi.stubGlobal('fetch', fetchMock);
    const send = async (expiresAt: Date) => {
      const { repo: r } = repo({
        findEndpointById: async () =>
          activeEndpoint(current, { previousSecret: previous, previousSecretExpiresAt: expiresAt }),
        markDelivered: async () => {},
      });
      await new WebhookDeliveryProcessor(r).process(delivery(), NOW);
      const init = fetchMock.mock.calls.at(-1)![1];
      return {
        body: init.body as string,
        header: (init.headers as Record<string, string>)['x-octap-webhook-signature'],
      };
    };

    const during = await send(new Date(NOW.getTime() + HOUR));
    expect(during.header.match(/v1=/g)).toHaveLength(2);
    expect(verifyWebhookSignature(during.body, during.header, previous, { now: NOW })).toBe(true);
    expect(verifyWebhookSignature(during.body, during.header, current, { now: NOW })).toBe(true);

    const after = await send(new Date(NOW.getTime() - 1));
    expect(after.header.match(/v1=/g)).toHaveLength(1);
    expect(verifyWebhookSignature(after.body, after.header, previous, { now: NOW })).toBe(false);
  });

  it('keeps only the start of a long answer', async () => {
    vi.stubGlobal('fetch', async () => response(500, 'x'.repeat(5000)));
    const { repo: r, recordAttempt } = repo({ scheduleRetry: async () => {} });
    await new WebhookDeliveryProcessor(r).process(delivery(), NOW);
    expect(recordAttempt).toHaveBeenCalledWith(
      'dlv-1',
      expect.objectContaining({ responseStatus: 500, responseBody: 'x'.repeat(1024), error: 'HTTP 500' }),
    );
  });

  it.each([
    [1, 1],
    [2, 5],
    [3, 30],
    [4, 120],
    [7, 1440],
    [8, 1440],
  ])('a non-2xx response on attempt %d schedules a retry %d minute(s) out', async (attemptCount, minutes) => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const scheduleRetry = vi.fn(async () => {});
    vi.stubGlobal('fetch', async () => response(503));
    const { repo: r, recordEndpointFailure } = repo({ scheduleRetry });

    await new WebhookDeliveryProcessor(r).process(delivery(attemptCount), NOW);

    expect(scheduleRetry).toHaveBeenCalledWith('dlv-1', new Date(NOW.getTime() + minutes * 60_000), 503, 'HTTP 503');
    expect(recordEndpointFailure).toHaveBeenCalledWith('ep-1', 'HTTP 503', NOW);
  });

  it('retries for about three days in all', () => {
    expect(MAX_DELIVERY_ATTEMPTS).toBe(9);
  });

  it('a network error schedules a retry with no response status', async () => {
    const scheduleRetry = vi.fn(async () => {});
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNREFUSED');
    });
    const { repo: r, recordAttempt } = repo({ scheduleRetry });

    await new WebhookDeliveryProcessor(r).process(delivery(), NOW);

    expect(scheduleRetry).toHaveBeenCalledWith('dlv-1', expect.any(Date), null, 'ECONNREFUSED');
    expect(recordAttempt).toHaveBeenCalledWith(
      'dlv-1',
      expect.objectContaining({ responseStatus: null, responseBody: null, error: 'ECONNREFUSED' }),
    );
  });

  it('a non-Error rejection is stringified', async () => {
    const scheduleRetry = vi.fn(async () => {});
    vi.stubGlobal('fetch', async () => {
      throw 'aborted';
    });

    await new WebhookDeliveryProcessor(repo({ scheduleRetry }).repo).process(delivery(), NOW);

    expect(scheduleRetry).toHaveBeenCalledWith('dlv-1', expect.any(Date), null, 'aborted');
  });

  it.each([
    ['a non-2xx response', async () => response(502), 502, 'HTTP 502'],
    [
      'a network error',
      async () => {
        throw new Error('connect ECONNREFUSED');
      },
      null,
      'connect ECONNREFUSED',
    ],
  ])(
    'a test event is tried once: %s dead-letters it on the first attempt, and is not held against the endpoint',
    async (_label, fetchImpl, status, error) => {
      const markDeadLetter = vi.fn(async () => {});
      vi.stubGlobal('fetch', fetchImpl);
      const { repo: r, recordEndpointFailure } = repo({
        markDeadLetter,
        scheduleRetry: () => expect.fail('a test event is never retried'),
      });

      await new WebhookDeliveryProcessor(r).process({ ...delivery(1), eventType: 'webhook.test' }, NOW);

      expect(markDeadLetter).toHaveBeenCalledWith('dlv-1', status, error);
      expect(recordEndpointFailure).not.toHaveBeenCalled();
    },
  );

  it('exhausting the attempt cap dead-letters instead of retrying again', async () => {
    const markDeadLetter = vi.fn(async () => {});
    vi.stubGlobal('fetch', async () => response(500));

    await new WebhookDeliveryProcessor(
      repo({ markDeadLetter, scheduleRetry: () => expect.fail('should not retry past the cap') }).repo,
    ).process(delivery(MAX_DELIVERY_ATTEMPTS), NOW);

    expect(markDeadLetter).toHaveBeenCalledWith('dlv-1', 500, 'HTTP 500');
  });

  it.each([
    ['disabled', { id: 'ep-1', status: 'DISABLED' }],
    ['deleted', undefined],
  ])(
    'a %s endpoint dead-letters immediately without an HTTP attempt, so it can be replayed',
    async (_label, endpoint) => {
      const markDeadLetter = vi.fn(async () => {});
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await new WebhookDeliveryProcessor(
        stub<WebhooksRepository>({ findEndpointById: async () => endpoint, markDeadLetter }),
      ).process(delivery());

      expect(fetchMock).not.toHaveBeenCalled();
      expect(markDeadLetter).toHaveBeenCalledWith('dlv-1', null, 'Endpoint is disabled or no longer exists');
    },
  );
});
