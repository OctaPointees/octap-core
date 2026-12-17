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
  const unrefunded = context.unrefunded ?? 0;
  const [subject, en, vi] = {
    SCHEDULED: [
      `${name} closes on OctaP on ${at}`,
      [
        `OctaP approved closing ${name}. It closes on ${at}.`,
        'Vouchers live today are ended.',
        'Unused vouchers customers bought with points are refunded as points, whatever their refund policy.',
        'Other vouchers customers hold, and any claimed from now on, are usable until the closing date at the latest.',
        'Until then customers can spend points on vouchers you take live. Nobody earns points and no campaign starts.',
        'Points and vouchers still unused on the closing date are lost.',
        'No license renewal or charge falls after the closing date. License time already paid is not refunded.',
        'Any Owner can cancel the closing from Settings before the date. Vouchers ended today stay ended; you can duplicate one.',
        'Tell your customers now: OctaP does not write to them.',
        'After the date, Owners can still read, check and export the sealed records in Audit.',
        'On that date the organization is archived for good: API keys are revoked and webhooks stop.',
      ],
      [
        `OctaP đã duyệt việc đóng ${name}. Tổ chức sẽ đóng vào ${at}.`,
        'Các voucher đang chạy được kết thúc từ hôm nay.',
        'Voucher khách đã mua bằng điểm mà chưa dùng được hoàn lại thành điểm, dù chính sách hoàn của voucher là gì.',
        'Các voucher khác khách đang giữ, và voucher nhận từ nay, chỉ dùng được đến ngày đóng.',
        'Đến ngày đó khách vẫn dùng điểm đổi các voucher bạn cho chạy. Không ai tích thêm điểm và không chiến dịch nào bắt đầu.',
        'Điểm và voucher chưa dùng vào ngày đóng sẽ mất.',
        'Không có gia hạn hay khoản phí license nào sau ngày đóng. Thời gian license đã trả không được hoàn.',
        'Bất kỳ Owner nào cũng huỷ được việc đóng trong phần Cài đặt trước ngày đó. Voucher đã kết thúc hôm nay vẫn kết thúc; bạn có thể nhân bản một voucher.',
        'Hãy báo cho khách hàng ngay: OctaP không gửi thư cho họ.',
        'Sau ngày đóng, Owner vẫn xem, kiểm tra và xuất các bản ghi đã niêm phong trong Audit.',
        'Đến ngày đó tổ chức được lưu trữ vĩnh viễn: API key bị thu hồi và webhook ngừng gửi.',
      ],
    ],
    CANCELLED: [
      `${name} will not close`,
      [
        `The closing of ${name} is cancelled. Everything works as before.`,
        'Vouchers ended when the closing was approved stay ended; you can duplicate one.',
      ],
      [
        `Việc đóng ${name} đã được huỷ. Mọi thứ hoạt động như trước.`,
        'Voucher đã kết thúc khi việc đóng được duyệt vẫn kết thúc; bạn có thể nhân bản một voucher.',
      ],
    ],
    CLOSED: [
      `${name} is closed on OctaP`,
      [
        `${name} was closed on ${at}. Its API keys are revoked and its webhooks have stopped.`,
        'Your customers can still read their history in the member portal.',
        'Owners can still read, check and export the sealed records in Audit.',
        ...(unrefunded > 0
          ? [
              `${unrefunded} unused vouchers customers bought with points could not be refunded before it closed. They are listed in the audit log, and OctaP's support has been told.`,
            ]
          : []),
      ],
      [
        `${name} đã đóng vào ${at}. API key đã bị thu hồi và webhook đã ngừng gửi.`,
        'Khách hàng vẫn xem được lịch sử của họ trong cổng khách hàng.',
        'Owner vẫn xem, kiểm tra và xuất các bản ghi đã niêm phong trong Audit.',
        ...(unrefunded > 0
          ? [
              `${unrefunded} voucher chưa dùng mà khách đã mua bằng điểm không hoàn được trước khi đóng. Các voucher này được ghi trong nhật ký audit, và bộ phận hỗ trợ của OctaP đã được báo.`,
            ]
          : []),
      ],
    ],
    REFUNDS_INCOMPLETE: [
      `${name}: ${unrefunded} vouchers bought with points are not refunded yet`,
      [
        `${unrefunded} unused vouchers customers of ${name} bought with points could not be refunded yet.`,
        `OctaP tries again every minute until the closing date, ${at}.`,
        'Anything still not refunded then is listed in the audit log.',
      ],
      [
        `${unrefunded} voucher chưa dùng mà khách của ${name} đã mua bằng điểm chưa hoàn được.`,
        `OctaP thử lại mỗi phút đến ngày đóng, ${at}.`,
        'Voucher nào vẫn chưa hoàn được khi đó sẽ được ghi trong nhật ký audit.',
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
