import { Logger } from '@nestjs/common';
import { emailQueueConfigured, type OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import type {
  ApplicationEmailContext,
  ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';
import type {
  OrganizationVerificationsRepository,
  ReturnedEmailContext,
} from '#infra/db/repositories/organization-verifications.repository.js';

/** How long a decision waits for its email before leaving it to the worker. */
const APPLICATION_EMAIL_WAIT_MS = 3_000;
const logger = new Logger('ApplicationEmail');

/**
 * The email the applicant gets once a System Admin decides their organization's application: approved
 * (with where to sign in), or rejected in general words: the System Admin's reason stays with them.
 * English, then Vietnamese.
 */
export function applicationEmail(context: ApplicationEmailContext): { subject: string; text: string } {
  const name = context.organizationName;
  const console = process.env.BUSINESS_CONSOLE_URL?.replace(/\/+$/, '') || null;
  const hello = context.applicantName ? [`Hello ${context.applicantName},`, ''] : [];
  const helloVi = context.applicantName ? [`Xin chào ${context.applicantName},`, ''] : [];
  const [subject, en, vi] = context.approved
    ? [
        `${name} is approved on OctaP / ${name} đã được OctaP duyệt`,
        [
          `OctaP approved ${name}. Its console is open: sign in with this Google account to set up your loyalty program.`,
          ...(console ? [console] : []),
        ],
        [
          `OctaP đã duyệt ${name}. Bạn đã có thể vào console: đăng nhập bằng tài khoản Google này để thiết lập chương trình khách hàng thân thiết.`,
          ...(console ? [console] : []),
        ],
      ]
    : [
        `${name} was not approved on OctaP / ${name} chưa được OctaP duyệt`,
        [
          `OctaP did not approve ${name}: the application did not meet OctaP's verification requirements.`,
          'You can send a new application.',
        ],
        [`OctaP chưa duyệt ${name}: hồ sơ chưa đáp ứng yêu cầu xác minh của OctaP.`, 'Bạn có thể gửi đơn mới.'],
      ];
  const text = [...hello, ...en, '', '—', '', ...helloVi, ...vi, '', 'OctaP'].join('\n');
  return { subject, text };
}

/**
 * Queues the applicant's email for a decided application and tries it at once; the worker retries.
 * Runs after the decision committed: a failure is logged, never undoes it. Nothing when email isn't
 * set up.
 */
export async function emailApplicationDecision(
  organizations: ConsoleOrganizationsRepository,
  emails: OutboundEmailsService,
  requestId: string,
): Promise<void> {
  if (!emailQueueConfigured()) return;
  try {
    const id = await organizations.queueApplicationEmail(requestId, (context) =>
      emails.compose(
        { to: context.to, ...applicationEmail(context) },
        { organizationId: context.organizationId, invitationId: null },
      ),
    );
    if (id) await emails.tryNow(id, APPLICATION_EMAIL_WAIT_MS);
  } catch (error) {
    logger.warn(`The email for application ${requestId} was not queued: ${(error as Error).message}`);
  }
}

/**
 * The email to the person whose certificate (and authorization papers) a System Admin sent back: what
 * to correct, and that the application waits for corrected ones. English, then Vietnamese.
 */
export function returnedEmail(context: ReturnedEmailContext): { subject: string; text: string } {
  const name = context.organizationName;
  const console = process.env.BUSINESS_CONSOLE_URL?.replace(/\/+$/, '') || null;
  const what = context.withPapers
    ? 'business registration certificate and authorization papers'
    : 'business registration certificate';
  const whatVi = context.withPapers
    ? 'giấy chứng nhận đăng ký doanh nghiệp và giấy tờ uỷ quyền'
    : 'giấy chứng nhận đăng ký doanh nghiệp';
  const text = [
    ...(context.name ? [`Hello ${context.name},`, ''] : []),
    `OctaP sent back the ${what} of ${name}.`,
    ...(context.reason ? [`Reason: ${context.reason}`] : []),
    'Send corrected ones from the console: the application waits for them.',
    ...(console ? [console] : []),
    '',
    '—',
    '',
    ...(context.name ? [`Xin chào ${context.name},`, ''] : []),
    `OctaP đã trả lại ${whatVi} của ${name}.`,
    ...(context.reason ? [`Lý do: ${context.reason}`] : []),
    'Hãy gửi lại bản đã sửa trong console: đơn vẫn chờ bạn.',
    ...(console ? [console] : []),
    '',
    'OctaP',
  ].join('\n');
  return { subject: `Documents for ${name} need correcting / Giấy tờ của ${name} cần sửa`, text };
}

/** Queues and tries the email for a certificate sent back (`returnedEmail`), as `emailApplicationDecision` does. */
export async function emailCertificateReturned(
  verifications: OrganizationVerificationsRepository,
  emails: OutboundEmailsService,
  organizationId: string,
): Promise<void> {
  if (!emailQueueConfigured()) return;
  try {
    const id = await verifications.queueReturnedEmail(organizationId, (context) =>
      emails.compose(
        { to: context.to, ...returnedEmail(context) },
        { organizationId: context.organizationId, invitationId: null },
      ),
    );
    if (id) await emails.tryNow(id, APPLICATION_EMAIL_WAIT_MS);
  } catch (error) {
    logger.warn(`The email for ${organizationId}'s returned certificate was not queued: ${(error as Error).message}`);
  }
}
