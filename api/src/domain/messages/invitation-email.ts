import { renderActionEmail, type ActionEmailContent, type RichText } from './code-email.js';
import type { Locale } from './locale.js';
import { LOGO_IMAGE } from './logo.js';

/** What an invitation email needs: who invites, to what, as which role, and the one-time link. */
export interface InvitationEmailInput {
  locale: Locale;
  organizationName: string;
  inviterName: string;
  role: 'OWNER' | 'BUSINESS_DEVELOPER';
  /** The address the invitation is for: the one to sign in with. */
  recipientEmail: string;
  /** The business console link that accepts it, with the one-time token. */
  link: string;
  expiresAt: Date;
}

/** An invitation email: its subject, the plain-text part, and the HTML with the logo it shows. */
export interface RenderedInvitationEmail {
  subject: string;
  text: string;
  html: string;
  inlineImages: (typeof LOGO_IMAGE)[];
}

/** The role's name as the business console shows it. */
const ROLE_NAMES = {
  vi: { OWNER: 'Chủ sở hữu', BUSINESS_DEVELOPER: 'Nhà phát triển' },
  en: { OWNER: 'Owner', BUSINESS_DEVELOPER: 'Business Developer' },
} as const;

/** The last day the link works, in Vietnam time: "27 thg 12, 2026" / "27 Dec 2026". */
export function invitationDeadline(locale: Locale, at: Date): string {
  return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    dateStyle: 'medium',
  }).format(at);
}

/** The invitation email, in the inviter's language. */
export function renderInvitationEmail(input: InvitationEmailInput): RenderedInvitationEmail {
  const content = invitationContent(input);
  // A business's or a person's name is in the subject: a line break there would start a new header.
  const subject = content.subject.replace(/[\r\n]+/g, ' ');
  return {
    subject,
    text: invitationText(input, content),
    html: renderActionEmail({ ...content, subject }),
    inlineImages: [LOGO_IMAGE],
  };
}

function invitationContent(input: InvitationEmailInput): ActionEmailContent {
  const role = ROLE_NAMES[input.locale][input.role];
  const until = invitationDeadline(input.locale, input.expiresAt);
  const org = { strong: input.organizationName };
  const inviter = { strong: input.inviterName };
  const recipient = { strong: input.recipientEmail };
  const action = { label: '', url: input.link };
  if (input.locale === 'vi')
    return {
      locale: 'vi',
      subject: `${input.inviterName} mời bạn tham gia ${input.organizationName} trên OctaP`,
      preheader: `Tham gia với vai trò ${role}. Liên kết dùng được đến ${until}.`,
      eyebrow: 'Lời mời tham gia nhóm',
      heading: `Tham gia ${input.organizationName} trên OctaP`,
      lead: [inviter, ' mời bạn tham gia ', org, ' với vai trò ', { strong: role }, '.'],
      action: { ...action, label: 'Chấp nhận lời mời' },
      linkHint: 'Nếu nút không mở được, hãy dán liên kết này vào trình duyệt:',
      paragraphs: [],
      meta: ['Đăng nhập bằng Google với ', recipient, ', địa chỉ nhận lời mời này.'],
      notes: [
        { tone: 'ok', strong: 'Dùng được một lần.', text: `Liên kết hết hạn vào ${until}.` },
        {
          tone: 'warn',
          strong: 'Không mong đợi lời mời này?',
          text: 'Hãy bỏ qua email này: không có gì thay đổi nếu bạn không chấp nhận.',
        },
      ],
      footer: ['OctaP · Gửi đến ', recipient, ' vì ', inviter, ' đã mời địa chỉ này vào nhóm của ', org, '.'],
    };
  return {
    locale: 'en',
    subject: `${input.inviterName} invited you to ${input.organizationName} on OctaP`,
    preheader: `Join as ${role === 'Owner' ? 'an' : 'a'} ${role}. The link works until ${until}.`,
    eyebrow: 'Team invitation',
    heading: `Join ${input.organizationName} on OctaP`,
    lead: [inviter, ' invited you to join ', org, ` as ${role === 'Owner' ? 'an' : 'a'} `, { strong: role }, '.'],
    action: { ...action, label: 'Accept invitation' },
    linkHint: "If the button doesn't open, paste this link into your browser:",
    paragraphs: [],
    meta: ['Sign in with Google as ', recipient, ', the address this invitation was sent to.'],
    notes: [
      { tone: 'ok', strong: 'Works once.', text: `The link expires on ${until}.` },
      {
        tone: 'warn',
        strong: "Didn't expect this?",
        text: 'Ignore this email: nothing changes unless you accept.',
      },
    ],
    footer: ['OctaP · Sent to ', recipient, ' because ', inviter, ' invited this address to ', org, "'s team."],
  };
}

/** The plain-text part, for clients that show no HTML: the same words, the link written out. */
function invitationText(input: InvitationEmailInput, content: ActionEmailContent): string {
  const flat = (parts: RichText) => parts.map((part) => (typeof part === 'string' ? part : part.strong)).join('');
  return [
    content.heading,
    '',
    flat(content.lead),
    '',
    `${content.action.label}: ${input.link}`,
    '',
    flat(content.meta ?? []),
    ...content.notes.map((note) => [note.strong, note.text].filter(Boolean).join(' ')),
    '',
    flat(content.footer),
  ].join('\n');
}
