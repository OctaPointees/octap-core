import type { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { emailQueueConfigured } from '#domain/mail/outbound-emails.service.js';
import type {
  ClosureEmailContext,
  ComposeClosureEmail,
} from '#infra/db/repositories/organization-closures.repository.js';

/** Dates as an Owner in Vietnam reads them. */
const when = (iso: string) =>
  `${new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(new Date(iso))} (Vietnam time)`;

/**
 * The email an organization's Owners get when its closing (#19) is scheduled, cancelled or done.
 * English, then Vietnamese.
 */
export function closureEmail(context: ClosureEmailContext): { subject: string; text: string } {
  const name = context.organizationName;
  const at = context.closesAt ? when(context.closesAt) : '';
  const contact = context.contactEmail
    ? [`Questions? Write to ${context.contactEmail}.`]
    : ['Questions? Reply to this email.'];
  const contactVi = context.contactEmail
    ? [`Có câu hỏi? Hãy viết cho ${context.contactEmail}.`]
    : ['Có câu hỏi? Hãy trả lời email này.'];
  const [subject, en, vi] = {
    SCHEDULED: [
      `${name} closes on OctaP on ${at}`,
      [
        `OctaP approved closing ${name}. It closes on ${at}.`,
        'Until then your customers can use the points and vouchers they hold, but nothing new is earned, created or activated.',
        'Tell your customers now: OctaP does not write to them. The founder can still cancel the closing from Settings before that date.',
        'On that date the organization is archived for good: API keys are revoked and webhooks stop.',
      ],
      [
        `OctaP đã duyệt việc đóng ${name}. Tổ chức sẽ đóng vào ${at}.`,
        'Đến lúc đó khách hàng vẫn dùng được điểm và voucher đang có, nhưng không tích điểm, tạo hay kích hoạt thêm gì mới.',
        'Hãy báo cho khách hàng ngay: OctaP không gửi thư cho họ. Người tạo tổ chức vẫn huỷ được việc đóng trong phần Cài đặt trước ngày đó.',
        'Đến ngày đó tổ chức được lưu trữ vĩnh viễn: API key bị thu hồi và webhook ngừng gửi.',
      ],
    ],
    CANCELLED: [
      `${name} will not close`,
      [`The closing of ${name} is cancelled. Everything works as before.`],
      [`Việc đóng ${name} đã được huỷ. Mọi thứ hoạt động như trước.`],
    ],
    CLOSED: [
      `${name} is closed on OctaP`,
      [
        `${name} was closed on ${at}. Its API keys are revoked and its webhooks have stopped.`,
        'Your customers can still read their history in the member portal.',
      ],
      [
        `${name} đã đóng vào ${at}. API key đã bị thu hồi và webhook đã ngừng gửi.`,
        'Khách hàng vẫn xem được lịch sử của họ trong cổng khách hàng.',
      ],
    ],
  }[context.kind] as [string, string[], string[]];
  const text = [...en, '', ...contact, '', '—', '', ...vi, '', ...contactVi, '', 'OctaP'].join('\n');
  return { subject, text };
}

/** The composer the closures repository queues with, or null when email isn't set up. */
export function closureEmailComposer(outbound: OutboundEmailsService): ComposeClosureEmail {
  if (!emailQueueConfigured()) return null;
  return (context) =>
    outbound.compose(
      { to: context.to, ...closureEmail(context) },
      { organizationId: context.organizationId, invitationId: null },
    );
}
