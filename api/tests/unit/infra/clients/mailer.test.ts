import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transport = { sendMail: vi.fn(), close: vi.fn() };
const createTransport = vi.fn(() => transport);
vi.mock('nodemailer', () => ({ createTransport }));

const { Mailer, MailError, mailConfigured } = await import('#infra/clients/mail/mailer.js');

const SMTP = {
  SMTP_HOST: 'smtp.gmail.com',
  SMTP_PORT: '587',
  SMTP_USER: 'octap@example.com',
  SMTP_PASSWORD: 'app-password',
  MAIL_FROM: 'OctaP <octap@example.com>',
};
const email = { to: 'person@example.com', subject: 'Hello', text: 'Body' };

describe('Mailer', () => {
  beforeEach(() => {
    for (const [name, value] of Object.entries(SMTP)) vi.stubEnv(name, value);
    transport.sendMail.mockReset().mockResolvedValue({ messageId: 'm' });
    createTransport.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('is configured only with every SMTP variable', () => {
    expect(mailConfigured()).toBe(true);
    vi.stubEnv('MAIL_FROM', '');
    expect(mailConfigured()).toBe(false);
  });

  it('sends from MAIL_FROM over one pooled STARTTLS connection, made once', async () => {
    const mailer = new Mailer();
    await mailer.send(email, 1000);
    await mailer.send(email, 1000);
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        pool: true,
        host: 'smtp.gmail.com',
        port: 587,
        secure: false,
        requireTLS: true,
        auth: { user: 'octap@example.com', pass: 'app-password' },
      }),
    );
    expect(transport.sendMail).toHaveBeenCalledWith({ from: 'OctaP <octap@example.com>', ...email });
    mailer.onModuleDestroy();
    expect(transport.close).toHaveBeenCalled();
  });

  it('sends HTML with its images inside the email, shown inline by cid', async () => {
    const mailer = new Mailer();
    const image = { cid: 'octap-logo', filename: 'octap.png', contentType: 'image/png', content: Buffer.from('png') };
    await mailer.send({ ...email, html: '<p>hi</p>', inlineImages: [image] }, 1000);
    expect(transport.sendMail).toHaveBeenCalledWith({
      from: 'OctaP <octap@example.com>',
      ...email,
      html: '<p>hi</p>',
      attachments: [{ ...image, contentDisposition: 'inline' }],
    });
    mailer.onModuleDestroy();
  });

  it('uses TLS from the start on port 465', async () => {
    vi.stubEnv('SMTP_PORT', '465');
    await new Mailer().send(email, 1000);
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ secure: true, requireTLS: false }));
  });

  it("fails a send the server refuses, or doesn't answer in time", async () => {
    // Only the SMTP code is kept: the server's text may quote the recipient's address.
    transport.sendMail.mockRejectedValueOnce(
      Object.assign(new Error('550 5.1.1 <minh@example.com>: Recipient address rejected'), { responseCode: 550 }),
    );
    await expect(new Mailer().send(email, 1000)).rejects.toThrow(new MailError('SMTP 550'));
    transport.sendMail.mockRejectedValueOnce(
      Object.assign(new Error('connect refused minh@x'), { code: 'ECONNECTION' }),
    );
    await expect(new Mailer().send(email, 1000)).rejects.toThrow(new MailError('ECONNECTION'));
    transport.sendMail.mockRejectedValueOnce(new Error('something about minh@example.com'));
    await expect(new Mailer().send(email, 1000)).rejects.toThrow(new MailError('unknown error'));

    vi.useFakeTimers();
    transport.sendMail.mockReturnValueOnce(new Promise(() => undefined));
    const slow = new Mailer().send(email, 500);
    const outcome = expect(slow).rejects.toMatchObject({
      message: 'no answer from SMTP within 500 ms',
      timedOut: true,
    });
    await vi.advanceTimersByTimeAsync(500);
    await outcome;
  });

  it('fails without SMTP set up, and closing an unused mailer is harmless', async () => {
    vi.stubEnv('SMTP_HOST', '');
    const mailer = new Mailer();
    await expect(mailer.send(email, 1000)).rejects.toThrow(MailError);
    mailer.onModuleDestroy();
  });
});
