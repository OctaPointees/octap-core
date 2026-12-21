# Messages

The words Core sends people, kept in one place: one template per flow, in Vietnamese and English,
rendered for its channel. Callers name a template and give its values; they never build text.

- `otp-messages.ts`: the one-time-code templates (`OtpMessage`), rendered by `renderOtpMessage` for
  `OneTimeCodesService.issue()`.

  | Template | Channel | Sent by |
  | --- | --- | --- |
  | `otp.sensitive_change` | Email | `ConsoleEmailCodeService`: a console change that affects customers |
  | `otp.phone_verify.sign_in` | SMS | `IdentityService`: a new customer's number on Core's sign-in page |
  | `otp.phone_verify.onboarding` | SMS | `ConsolePhoneService`: a console user's own number |
  | `otp.phone_verify.change` | SMS | `CustomerPhoneService`: a member adds or changes their number |
  | `otp.test` | SMS, email | `TestMessagesService`: the test-message page |

  A template used on a channel it isn't written for throws before any limit is spent.
- `code-email.ts`: the HTML of OctaP's emails, in the sign-in page's colors and type (Manrope, then
  Helvetica; JetBrains Mono; `#9f0261`). One frame (logo, heading, notes, footer) around a code
  (`renderCodeEmail`) or a button with the link written out under it (`renderActionEmail`, http(s)
  links only). Tables and inline styles only, light only, every value escaped. The plain-text part is
  built from the same content.
- `invitation-email.ts`: the invitation to join a business's team (`renderInvitationEmail`), for
  `ConsoleOrganizationsService.invite` and `resendInvitation`. Written in the inviter's language,
  since the invitee's isn't known; roles named as the business console names them. It goes through
  the email queue (`domain/mail`), which keeps its HTML sealed with its text.
- `logo.ts`: the octopus tile as a PNG, sent inside each email (`cid:`): clients drop SVG, and a
  linked image would be fetched from a server.
- `sms-text.ts`: an SMS stays one 160-character GSM-7 message. Vietnamese is written without marks
  (one marked letter drops an SMS to 70 characters), and a business's name is cleaned to GSM-7 and cut
  to 40 characters, the room the longest template leaves.
- `locale.ts`: the reader's language from `Accept-Language` (`vi` or `en`, by preference), else
  Vietnamese. Controllers read it; services take a `Locale`.

## Rules for a template

- Say what the code is for and, where there is one, which business. An email's subject starts with
  the code ("482019 - OctaP verification code for …"): Gmail and Apple Mail read it there to
  offer the code (Gmail's "Copy code"). Inboxes and lock screens show it too, which is accepted: a
  code works once, for 5 minutes, and only in the session that asked for it.
- Every message says OctaP never asks for the code. No links in an SMS.
- The SMS texts are the ones OctaP registers with Vietnamese carriers for its brandname. Changing one
  means registering it again before it reaches mainnet.
- The designs live on the "OctaP verification code templates" canvas.
