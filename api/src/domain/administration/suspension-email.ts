import type { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { emailQueueConfigured } from '#domain/mail/outbound-emails.service.js';
import type {
  ComposeSuspensionEmail,
  SuspensionEmailContext,
} from '#infra/db/repositories/organization-suspensions.repository.js';

/** Dates as an Owner in Vietnam reads them. */
const when = (iso: string) =>
  `${new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(new Date(iso))} (Vietnam time)`;

/**
 * The email an organization's Owners get when OctaP schedules, applies, cancels or lifts a suspension
 * (OCT-439): when, the notice the System Admin wrote, and whom to write if it is a mistake. Never the
 * reason code or the System Admin's own reason. English, then Vietnamese.
 */
export function suspensionEmail(context: SuspensionEmailContext): { subject: string; text: string } {
  const name = context.organizationName;
  const notice = context.notice ? [`OctaP's note: ${context.notice}`, ''] : [];
  const noticeVi = context.notice ? [`Ghi chú của OctaP: ${context.notice}`, ''] : [];
  const contact = context.contactEmail
    ? [`If you think this is a mistake, write to ${context.contactEmail}.`]
    : ['If you think this is a mistake, reply to this email.'];
  const contactVi = context.contactEmail
    ? [`Nếu bạn nghĩ đây là nhầm lẫn, hãy viết cho ${context.contactEmail}.`]
    : ['Nếu bạn nghĩ đây là nhầm lẫn, hãy trả lời email này.'];
  const at = context.effectiveAt ? when(context.effectiveAt) : '';
  const [subject, en, vi] = {
    SCHEDULED: [
      `${name} will be suspended on OctaP on ${at}`,
      [
        `OctaP will suspend ${name} on ${at}. Until then everything works as usual.`,
        'Once suspended, your API keys stop working and your customers cannot earn or redeem points with you. Your team can still sign in to the console.',
        "Your customers keep their points and see your shop as paused. OctaP doesn't tell them anything; what to tell them is up to you.",
      ],
      [
        `OctaP sẽ tạm ngưng ${name} vào ${at}. Đến lúc đó mọi thứ vẫn hoạt động bình thường.`,
        'Khi bị tạm ngưng, API key của bạn ngừng hoạt động và khách hàng không tích hay đổi điểm với bạn được. Đội của bạn vẫn đăng nhập console được.',
        'Khách hàng vẫn giữ điểm và thấy cửa hàng của bạn đang tạm dừng. OctaP không thông báo gì cho họ; thông báo thế nào là do bạn quyết định.',
      ],
    ],
    SUSPENDED: [
      `${name} is suspended on OctaP`,
      [
        `OctaP suspended ${name} on ${at}. Your API keys answer 403 and your customers cannot earn or redeem points with you until it is lifted.`,
        "Your customers keep their points and see your shop as paused. OctaP doesn't tell them anything; what to tell them is up to you.",
      ],
      [
        `OctaP đã tạm ngưng ${name} vào ${at}. API key của bạn trả 403 và khách hàng không tích hay đổi điểm với bạn được cho đến khi được gỡ.`,
        'Khách hàng vẫn giữ điểm và thấy cửa hàng của bạn đang tạm dừng. OctaP không thông báo gì cho họ; thông báo thế nào là do bạn quyết định.',
      ],
    ],
    CANCELLED: [
      `The suspension of ${name} is cancelled`,
      [`OctaP cancelled the suspension it had scheduled for ${name}. Nothing changes.`],
      [`OctaP đã huỷ việc tạm ngưng ${name} đã lên lịch. Không có gì thay đổi.`],
    ],
    REINSTATED: [
      `${name} is active again on OctaP`,
      [`OctaP lifted the suspension of ${name}. Your API keys work again.`],
      [`OctaP đã gỡ tạm ngưng ${name}. API key của bạn hoạt động lại.`],
    ],
  }[context.kind] as [string, string[], string[]];
  const asks = context.kind === 'SCHEDULED' || context.kind === 'SUSPENDED';
  const text = [
    ...en,
    '',
    ...(asks ? [...notice, ...contact, ''] : []),
    '—',
    '',
    ...vi,
    '',
    ...(asks ? [...noticeVi, ...contactVi, ''] : []),
    'OctaP',
  ].join('\n');
  return { subject, text };
}

/** The composer the suspensions repository queues with, or null when email isn't set up. */
export function suspensionEmailComposer(outbound: OutboundEmailsService): ComposeSuspensionEmail {
  if (!emailQueueConfigured()) return null;
  return (context) =>
    outbound.compose(
      { to: context.to, ...suspensionEmail(context) },
      { organizationId: context.organizationId, invitationId: null },
    );
}
