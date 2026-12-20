# One-time codes (OCT-423)

A 6-digit code sent to a phone number by SMS or to an email address, for a purpose (below). One set of calls issues and checks codes for both channels; the purpose that uses
them (OCT-280's phone step) doesn't care which.

- `one-time-codes.service.ts`: `issue()` and `verify()`.
  - `issue()` takes the message to send as well as the target: a template from `domain/messages`
    (one per flow, Vietnamese or English, by the reader's `Accept-Language`). Email codes go out as
    HTML with a plain-text part; the SMS text, and a test message's body, is the template's.
  - A code works 5 minutes, once, and takes 5 wrong tries. A newer code for the same channel,
    destination and purpose replaces the older one.
  - Only an HMAC of the code is stored (`OTP_CODE_KEY`), bound to its channel, destination and
    purpose, so a code never works for another destination.
  - Limits, in Redis: one code per destination and purpose every 60 seconds, 5 per destination an
    hour, 20 per IP and 10 per requester an hour. When Redis can't count, no code is sent (503).
  - `verify()` answers only `true` or `false`: wrong, expired, used, replaced and locked look the same.
- `destination.ts`: destinations as codes are kept under. Email lowercased; phone in E.164, a
  Vietnamese `0912 345 678` read as `+84912345678`.
- `test-messages.service.ts`, behind `GET`/`POST /v1/platform/test-messages` (System Admins only):
  the messages mock delivery kept, with their codes and state, and a `TEST` code to send and check.
  With `smtp` off mainnet they hold SMS codes only, and a `TEST` email code is really emailed.
- Purposes: `TEST` (the test-message page), `PHONE_VERIFY` (a customer's number),
  `CONSOLE_PHONE_VERIFY` (a console user's number before applying for an organization; its own
  purpose, so a customer's code never verifies a console account), and `SENSITIVE_CHANGE`: the code a console user gets at their own sign-in email before a change that
  affects the business's customers (`domain/identity/console-email-code.service.ts`).
- `one-time-code-retention.worker.ts` (worker): deletes codes, and their test messages, a day after
  they were sent.

## Delivery

- `OTP_DELIVERY=mock`: nothing is sent, and each message is kept in `test_messages` with its plain
  code, for System Admins to read on dev and staging (the internal-otp site in `octap-web`). Boot
  refuses `mock` on mainnet.
- `OTP_DELIVERY=smtp` (needs `SMTP_*`, `domain/mail`): an email code is emailed **within the
  request**, with a 10-second deadline. Off mainnet a copy is kept as a test message too
  (`emailed: true`), so the internal-otp site shows every code, sent or not (decided 2026-12-20); on
  mainnet nothing is kept in plain. A code lives 5 minutes, so there is
  no queue or retry. When the send fails, the code is deleted and only the resend wait is given back
  (the hourly counts stay taken, so a failing mail server isn't asked again and again); the answer is
  503, so the person can ask again at once. When it runs out of time, the code is kept, since the
  email may still arrive, and the resend wait is given back too.
  SMS codes are still test messages (the test-message routes stay on off mainnet); on mainnet they
  are refused (503) until there is an SMS provider.

Without `OTP_DELIVERY` and `OTP_CODE_KEY`, issuing and checking codes answer 503 and the
test-message routes 404.
