# Mail

Email out, over SMTP (Gmail with an App Password on staging, `infra/README.md`). SMTP isn't HTTP, so
`Mailer` (`infra/clients/mail/mailer.ts`, nodemailer) is the one vendor call not made with `fetch`.
It keeps a pooled STARTTLS connection and gives every send a deadline.

Two ways to send, by how long the email may wait:

| | Within the request | Queued (`outbound_emails`) |
| --- | --- | --- |
| For | One-time codes (`domain/otp`, `OTP_DELIVERY=smtp`) | Invitations; later, notification emails |
| Waits | 10 s, then 503: the code is dropped and its limits given back | 3 s (`tryNow`), then the answer says `SENDING` and the worker goes on |
| Retries | None: the person asks again (a code lives 5 minutes) | After 1, 5 and 30 minutes and 2 hours, then `FAILED` |

## The queue

- `OutboundEmailsService.compose()` makes the row; the caller inserts it with `queueEmail(tx, …)` in
  the transaction of what it is about, so an invitation never exists without its email, or the
  other way round.
- The text is sealed with AES-256-GCM under `OUTBOUND_EMAIL_KEY`, the row id as AAD, because an
  invitation's text holds its one-time link; its HTML, when it has one, is sealed the same way under
  its own AAD (`<id>:html`) and sent with OctaP's logo inside it (`domain/messages`). Both are
  cleared once sent or given up. `lastError` keeps
  the SMTP server's answer, never the text.
- A row is claimed (`SENDING`, one more attempt) before it is sent, so the API's immediate try and
  the worker never both send it. A claim older than 5 minutes belongs to a process that died mid-send
  and is taken again (that email may then arrive twice).
- `OutboundEmailWorker` (worker) sends what is due every `OUTBOUND_EMAIL_POLL_INTERVAL_MS` (15 s).
  Without SMTP or the key it does nothing and the queue waits.

What "sent" means: the SMTP server accepted the email. Whether it reached the inbox, or Spam, Core
can't know.
