import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceUnavailableException } from '@nestjs/common';
import { EkycClient, EkycRequestError, ekycConfigured } from '#infra/clients/ekyc/ekyc.client.js';

const image = (label: string) => ({ buffer: Buffer.from(label), mimetype: 'image/png' });
const json = (status: number, body: unknown) =>
  new Response(body === undefined ? 'not json' : JSON.stringify(body), { status });

describe('EkycClient', () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('EKYC_URL', 'http://ekyc.internal:8080');
    vi.stubEnv('EKYC_SERVICE_KEY', 'shared-key');
  });
  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('is off until both settings are there', () => {
    expect(ekycConfigured()).toBe(true);
    vi.stubEnv('EKYC_SERVICE_KEY', ' ');
    expect(ekycConfigured()).toBe(false);
  });

  it('answers 503 without calling anything when it is not set up', async () => {
    vi.stubEnv('EKYC_URL', '');
    await expect(new EkycClient().challenge()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks for a challenge with the shared key', async () => {
    fetchMock.mockResolvedValue(json(200, { challengeId: 'c', actions: ['neutral'], expiresAt: 1, token: 't' }));
    expect(await new EkycClient().challenge()).toMatchObject({ challengeId: 'c', token: 't' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://ekyc.internal:8080/v1/liveness/challenges');
    expect(init).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer shared-key' } });
  });

  it('sends the photos in order, with what the card must match', async () => {
    fetchMock.mockResolvedValue(json(200, { status: 'passed', reasons: [] }));
    await new EkycClient().verify({
      token: 't',
      frames: [image('f0'), image('f1')],
      front: image('front'),
      back: { buffer: Buffer.from('back'), mimetype: '' },
      mirrored: true,
      expectedNationalId: '079200001234',
      expectedFullName: 'An',
    });
    const form = fetchMock.mock.calls[0][1]!.body as FormData;
    expect(form.get('token')).toBe('t');
    expect(form.getAll('frames').map((file) => (file as File).name)).toEqual(['frame-0', 'frame-1']);
    expect((form.get('back') as File).type).toBe('application/octet-stream');
    expect(form.get('mirrored')).toBe('true');
    expect(form.get('expectedNationalId')).toBe('079200001234');
    expect(form.get('expectedFullName')).toBe('An');
  });

  it('reads a card alone and keeps only whether it will do, with its issues', async () => {
    fetchMock.mockResolvedValue(
      json(200, { idCard: { nationalId: '079200001234' }, readable: false, issues: ['id_unreadable', 7, 'blurry'] }),
    );
    expect(await new EkycClient().readCard(image('front'), image('back'))).toEqual({
      readable: false,
      issues: ['id_unreadable', 'blurry'],
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://ekyc.internal:8080/v1/id-cards/read');
    const form = init!.body as FormData;
    expect([(form.get('front') as File).name, (form.get('back') as File).name]).toEqual(['front', 'back']);
  });

  it('takes an answer without readable for a card that will not do', async () => {
    fetchMock.mockResolvedValue(json(200, { idCard: null }));
    expect(await new EkycClient().readCard(image('front'), image('back'))).toEqual({ readable: false, issues: [] });
  });

  it('leaves out what the card need not match', async () => {
    fetchMock.mockResolvedValue(json(200, { status: 'failed', reasons: [] }));
    await new EkycClient().verify({ token: 't', frames: [], front: image('f'), back: image('b'), mirrored: false });
    const form = fetchMock.mock.calls[0][1]!.body as FormData;
    expect(form.has('expectedNationalId')).toBe(false);
    expect(form.has('expectedFullName')).toBe(false);
  });

  it('passes a refused photo on as a request error, and anything else as 503', async () => {
    const client = new EkycClient();
    fetchMock.mockResolvedValueOnce(json(400, { error: 'image_too_small', message: 'Too small' }));
    await expect(client.challenge()).rejects.toMatchObject({
      status: 400,
      code: 'image_too_small',
      message: 'Too small',
    });
    fetchMock.mockResolvedValueOnce(json(422, undefined));
    await expect(client.challenge()).rejects.toBeInstanceOf(EkycRequestError);
    fetchMock.mockResolvedValueOnce(json(401, { error: 'unauthorized' }));
    await expect(client.challenge()).rejects.toBeInstanceOf(ServiceUnavailableException);
    fetchMock.mockResolvedValueOnce(json(500, undefined));
    await expect(client.challenge()).rejects.toBeInstanceOf(ServiceUnavailableException);
    fetchMock.mockResolvedValueOnce(json(200, undefined));
    await expect(client.challenge()).rejects.toBeInstanceOf(ServiceUnavailableException);
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(client.challenge()).rejects.toBeInstanceOf(ServiceUnavailableException);
    fetchMock.mockRejectedValueOnce('down');
    await expect(client.challenge()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
