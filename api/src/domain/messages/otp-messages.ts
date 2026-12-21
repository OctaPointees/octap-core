import type { OneTimeCodeChannel } from '@octap/contracts';
import { renderCodeEmail, type CodeEmailContent } from './code-email.js';
import type { Locale } from './locale.js';
import { LOGO_IMAGE } from './logo.js';
import { smsName } from './sms-text.js';

/**
 * Which message carries a one-time code, and what it needs besides the code. One template per flow,
 * so the reader is told what the code is for. The SMS texts are the ones OctaP registers with the
 * carriers for its brandname: only the bracketed parts (the code, the business's name) change.
 */
export type OtpMessage =
  /** The test-message page's code (`TEST`), by SMS or email. */
  | { template: 'otp.test'; locale: Locale }
  /** A console user's code at their sign-in email, before a change that affects a business's customers. */
  | { template: 'otp.sensitive_change'; locale: Locale; organizationName: string; recipientEmail: string }
  /** A new customer verifies their number on Core's sign-in page, to join a business. */
  | { template: 'otp.phone_verify.sign_in'; locale: Locale; organizationName: string }
  /** A console user verifies their own number before applying for an organization. */
  | { template: 'otp.phone_verify.onboarding'; locale: Locale }
  /** A signed-in member adds or changes the number a business has for them. */
  | { template: 'otp.phone_verify.change'; locale: Locale; organizationName: string };

export type OtpTemplate = OtpMessage['template'];

/** A rendered message: `text` is the SMS, or the email's plain-text part. */
export interface RenderedMessage {
  text: string;
  email?: {
    subject: string;
    html: string;
    inlineImages: Array<typeof LOGO_IMAGE>;
  };
}

/** The channels each template is written for. */
const CHANNELS: Record<OtpTemplate, readonly OneTimeCodeChannel[]> = {
  'otp.test': ['SMS', 'EMAIL'],
  'otp.sensitive_change': ['EMAIL'],
  'otp.phone_verify.sign_in': ['SMS'],
  'otp.phone_verify.onboarding': ['SMS'],
  'otp.phone_verify.change': ['SMS'],
};

/** When a code was asked for, in Vietnam's time, as the reader writes dates. */
export function requestedAt(locale: Locale, at: Date): string {
  const formatted = new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(at);
  return `${formatted} (GMT+7)`;
}

/** Throws for a template not written for `channel`: a caller's mistake, never a person's. */
export function requireOtpChannel(template: OtpTemplate, channel: OneTimeCodeChannel): void {
  if (!CHANNELS[template].includes(channel)) throw new Error(`${template} is not written for ${channel}`);
}

/** The message for `code`, sent on `channel`. */
export function renderOtpMessage(
  channel: OneTimeCodeChannel,
  message: OtpMessage,
  code: string,
  now: Date,
): RenderedMessage {
  requireOtpChannel(message.template, channel);
  if (channel === 'SMS') return { text: smsText(message, code) };
  const content = emailContent(message, code, now);
  return {
    text: emailText(content),
    // A business's name is in the subject: a line break there would start a new header.
    email: {
      subject: content.subject.replace(/[\r\n]+/g, ' '),
      html: renderCodeEmail(content),
      inlineImages: [LOGO_IMAGE],
    },
  };
}

/**
 * The SMS: GSM-7 only (Vietnamese without marks), so it stays one 160-character SMS. The business's
 * name is cut to 40 characters, which the longest template leaves room for.
 */
function smsText(message: OtpMessage, code: string): string {
  const vi = message.locale === 'vi';
  switch (message.template) {
    case 'otp.test':
      return vi
        ? `OctaP: ${code} la ma xac minh thu nghiem. Het han sau 5 phut. Khong chia se ma nay.`
        : `OctaP: ${code} is your test verification code. Expires in 5 minutes. Never share it.`;
    case 'otp.phone_verify.sign_in': {
      const name = smsName(message.organizationName) || (vi ? 'doanh nghiep' : 'the business');
      return vi
        ? `OctaP: Ma xac minh so dien thoai de tham gia ${name} la ${code}. Het han sau 5 phut. Khong chia se ma nay voi bat ky ai.`
        : `OctaP: Your code to verify your phone and join ${name} is ${code}. Expires in 5 minutes. Never share this code.`;
    }
    case 'otp.phone_verify.onboarding':
      return vi
        ? `OctaP: Ma xac minh so dien thoai cho tai khoan doanh nghiep OctaP cua ban la ${code}. Het han sau 5 phut. Khong chia se ma nay.`
        : `OctaP: Your code to verify the phone on your OctaP business account is ${code}. Expires in 5 minutes. Never share it.`;
    case 'otp.phone_verify.change': {
      const name = smsName(message.organizationName) || (vi ? 'doanh nghiep' : 'the business');
      return vi
        ? `OctaP: Ma doi so dien thoai tai ${name} la ${code}. Het han sau 5 phut. Neu ban khong yeu cau, hay bo qua tin nay.`
        : `OctaP: Your code to change your phone number at ${name} is ${code}. Expires in 5 minutes. Didn't ask? Ignore this.`;
    }
    case 'otp.sensitive_change':
      throw new Error('otp.sensitive_change is not written for SMS');
  }
}

function emailContent(message: OtpMessage, code: string, now: Date): CodeEmailContent {
  const vi = message.locale === 'vi';
  const neverAsk = vi
    ? 'OctaP không bao giờ hỏi mã này qua điện thoại, tin nhắn hay email.'
    : 'OctaP never asks for this code by phone, message or email.';
  switch (message.template) {
    case 'otp.sensitive_change': {
      const org = { strong: message.organizationName };
      const email = { strong: message.recipientEmail };
      return vi
        ? {
            locale: 'vi',
            subject: `${code} - Mã xác minh OctaP cho ${message.organizationName}`,
            preheader: 'Dùng mã trong 5 phút để xác nhận thay đổi trong bảng điều khiển.',
            eyebrow: 'Xác nhận thay đổi',
            heading: 'Mã xác minh của bạn',
            lead: [
              'Bạn vừa yêu cầu một thay đổi trong bảng điều khiển của ',
              org,
              '. Thay đổi này ảnh hưởng đến khách hàng của doanh nghiệp, nên cần mã này để xác nhận đó là bạn.',
            ],
            code,
            codeMeta: 'Hết hạn sau 5 phút · Chỉ dùng một lần',
            paragraphs: [
              'Nhập mã vào bảng điều khiển OctaP. Sau khi xác nhận, bạn có 30 phút để thực hiện các thay đổi mà không cần mã mới.',
            ],
            meta: [`Yêu cầu lúc ${requestedAt('vi', now)}`],
            notes: [
              { tone: 'ok', text: neverAsk },
              {
                tone: 'warn',
                strong: 'Không phải bạn yêu cầu?',
                text: 'Đừng nhập mã. Ai đó có thể đang dùng phiên đăng nhập của bạn: hãy đăng xuất khỏi các thiết bị lạ và bảo mật tài khoản Google.',
              },
            ],
            footer: [
              'Gửi tới ',
              email,
              ' vì bạn là thành viên của ',
              org,
              ' trên OctaP. Đây là email tự động, vui lòng không trả lời.',
            ],
          }
        : {
            locale: 'en',
            subject: `${code} - OctaP verification code for ${message.organizationName}`,
            preheader: 'Use it within 5 minutes to confirm a change in your console.',
            eyebrow: 'Confirm a change',
            heading: 'Your verification code',
            lead: [
              'You asked to make a change in the console of ',
              org,
              '. It affects the business’s customers, so this code confirms it’s you.',
            ],
            code,
            codeMeta: 'Expires in 5 minutes · Works once',
            paragraphs: [
              'Enter it in the OctaP console. Once confirmed, you have 30 minutes to make changes without a new code.',
            ],
            meta: [`Requested at ${requestedAt('en', now)}`],
            notes: [
              { tone: 'ok', text: neverAsk },
              {
                tone: 'warn',
                strong: 'Didn’t ask for this?',
                text: 'Don’t enter the code. Someone may be using your signed-in session: sign out of devices you don’t recognise and secure your Google account.',
              },
            ],
            footer: [
              'Sent to ',
              email,
              ' because you’re a member of ',
              org,
              ' on OctaP. This is an automated email; replies aren’t read.',
            ],
          };
    }
    case 'otp.test':
      return vi
        ? {
            locale: 'vi',
            subject: `${code} - Mã xác minh thử nghiệm OctaP`,
            preheader: 'Mã thử nghiệm từ trang tin nhắn thử nghiệm.',
            eyebrow: 'Thử nghiệm',
            heading: 'Mã xác minh thử nghiệm',
            lead: ['Mã này được gửi từ trang tin nhắn thử nghiệm của OctaP để kiểm tra luồng gửi mã.'],
            code,
            codeMeta: 'Hết hạn sau 5 phút · Chỉ dùng một lần',
            paragraphs: [],
            notes: [{ tone: 'ok', text: neverAsk }],
            footer: ['Đây là email tự động, vui lòng không trả lời.'],
          }
        : {
            locale: 'en',
            subject: `${code} - OctaP test verification code`,
            preheader: 'A test code from the test-message page.',
            eyebrow: 'Test',
            heading: 'Your test verification code',
            lead: ['This code was sent from OctaP’s test-message page, to try the code flow.'],
            code,
            codeMeta: 'Expires in 5 minutes · Works once',
            paragraphs: [],
            notes: [{ tone: 'ok', text: neverAsk }],
            footer: ['This is an automated email; replies aren’t read.'],
          };
    default:
      throw new Error(`${message.template} is not written for EMAIL`);
  }
}

/** The email's plain-text part, from the same content: the code first, for previews and screen readers. */
function emailText(content: CodeEmailContent): string {
  const plain = (parts: CodeEmailContent['lead']) =>
    parts.map((part) => (typeof part === 'string' ? part : part.strong)).join('');
  return [
    `${content.heading}: ${content.code}`,
    `${plain(content.lead)} ${content.codeMeta}.`,
    ...content.paragraphs,
    ...content.notes.map((note) => (note.strong ? `${note.strong} ${note.text}` : note.text)),
    [content.meta ? plain(content.meta) : '', plain(content.footer)].filter(Boolean).join('\n'),
  ].join('\n\n');
}
