import type { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { emailQueueConfigured } from '#domain/mail/outbound-emails.service.js';
import type {
  BudgetAlertEmailContext,
  ComposeBudgetAlertEmail,
} from '#infra/db/repositories/budget-alerts.repository.js';

const number = (value: number) => new Intl.NumberFormat('en-US').format(value);
const numberVi = (value: number) => new Intl.NumberFormat('vi-VN').format(value);
const when = (iso: string, timeZone: string, locale: string) =>
  new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'long', timeStyle: 'short' }).format(new Date(iso));

/** The program's budget and top-up in the business console; null when `BUSINESS_CONSOLE_URL` isn't set. */
function budgetLink(slug: string): string | null {
  const base = process.env.BUSINESS_CONSOLE_URL?.replace(/\/+$/, '');
  return base ? `${base}/organizations/${encodeURIComponent(slug)}/settings/program` : null;
}

/**
 * The email every Owner gets with a budget alert, while "Email me budget alerts" is on: what OctaP
 * saw, what it means and where to top up. English, then Vietnamese.
 */
export function budgetAlertEmail(context: BudgetAlertEmailContext): { subject: string; text: string } {
  const name = context.organizationName;
  const { event } = context;
  let subject: string;
  let en: string[];
  let vi: string[];
  if (event.type === 'budget.low' && event.data.trigger === 'USED_PERCENT') {
    const { threshold, remaining } = event.data;
    subject = `${name}: ${threshold}% of the points budget is used`;
    en = [
      `${name} has used ${threshold}% of its points budget. ${number(remaining)} points are left to issue.`,
      'When the budget runs out, new earns wait for a top-up for up to 72 hours, then fail: customers get no points for those purchases.',
    ];
    vi = [
      `${name} đã dùng ${threshold}% budget điểm. Còn ${numberVi(remaining)} điểm có thể phát.`,
      'Khi hết budget, các lượt tích điểm mới sẽ chờ nạp thêm tối đa 72 giờ rồi thất bại: khách không nhận được điểm cho các đơn đó.',
    ];
  } else if (event.type === 'budget.low') {
    const { daysLeft, remaining } = event.data;
    subject = `${name}: the points budget lasts about ${daysLeft} more days`;
    en = [
      `At the last 30 days' pace, ${name}'s points budget (${number(remaining)} points left) lasts about ${daysLeft} more days.`,
    ];
    vi = [
      `Với tốc độ 30 ngày qua, budget điểm của ${name} (còn ${numberVi(remaining)} điểm) đủ dùng khoảng ${daysLeft} ngày nữa.`,
    ];
  } else if (event.type === 'budget.issuance_unusual' && event.data.trigger === 'DAILY_ABOVE') {
    const { points, threshold } = event.data;
    subject = `${name}: ${number(points)} points issued today, more than your limit`;
    en = [
      `${name} has issued ${number(points)} points today, more than the ${number(threshold)} a day you set an alert for.`,
      'If you did not expect it, check your recent transactions and API keys: a leaked key or a faulty integration looks like this. Revoke a key you do not recognise.',
    ];
    vi = [
      `${name} đã phát ${numberVi(points)} điểm hôm nay, vượt mốc ${numberVi(threshold)} điểm một ngày bạn đã đặt.`,
      'Nếu điều này không như dự kiến, hãy xem các giao dịch gần đây và API key: một key bị lộ hoặc tích hợp bị lỗi trông giống như vậy. Thu hồi key bạn không nhận ra.',
    ];
  } else if (event.type === 'budget.issuance_unusual') {
    const { threshold, lastEarnAt } = event.data;
    const since = lastEarnAt ? when(lastEarnAt, context.timeZone, 'en-GB') : 'a while';
    const sinceVi = lastEarnAt ? when(lastEarnAt, context.timeZone, 'vi-VN') : 'một thời gian';
    subject = `${name}: no points issued in ${threshold} hours`;
    en = [
      `${name} has issued no points for ${threshold} hours, since ${since}.`,
      'If your store is open, check that it still sends earns to OctaP: its API key, its server and its logs.',
    ];
    vi = [
      `${name} chưa phát điểm nào trong ${threshold} giờ, kể từ ${sinceVi}.`,
      'Nếu cửa hàng đang mở, hãy kiểm tra xem hệ thống còn gửi lượt tích điểm tới OctaP không: API key, máy chủ và nhật ký của nó.',
    ];
  } else {
    const { earns, points, awaitingUntil } = event.data;
    subject = `${name}: customers' points are waiting for a budget top-up`;
    en = [
      `${name}'s points budget can't cover ${earns === 1 ? 'an earn' : `${number(earns)} earns`} (${number(points)} points). Customers get them as soon as a top-up covers them.`,
      `Without one, they fail on ${when(awaitingUntil, context.timeZone, 'en-GB')} and those customers get no points.`,
    ];
    vi = [
      `Budget điểm của ${name} không đủ cho ${numberVi(earns)} lượt tích điểm (${numberVi(points)} điểm). Khách sẽ nhận được ngay khi bạn nạp thêm đủ.`,
      `Nếu không nạp, các lượt này thất bại vào ${when(awaitingUntil, context.timeZone, 'vi-VN')} và khách không nhận được điểm.`,
    ];
  }
  const link = budgetLink(context.organizationSlug);
  const text = [
    ...en,
    '',
    link
      ? `Top up or change these alerts: ${link}`
      : 'Top up or change these alerts in the console, under Settings, Program.',
    '',
    '—',
    '',
    ...vi,
    '',
    link
      ? `Nạp thêm hoặc đổi các cảnh báo này: ${link}`
      : 'Nạp thêm hoặc đổi các cảnh báo này trong console, mục Settings, Program.',
    '',
    'OctaP',
  ].join('\n');
  return { subject, text };
}

/** The composer budget alerts queue with, or null when email isn't set up. */
export function budgetAlertEmailComposer(outbound: OutboundEmailsService): ComposeBudgetAlertEmail {
  if (!emailQueueConfigured()) return null;
  return (context) =>
    outbound.compose(
      { to: context.to, ...budgetAlertEmail(context) },
      { organizationId: context.organizationId, invitationId: null },
    );
}
