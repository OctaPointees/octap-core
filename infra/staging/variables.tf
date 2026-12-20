variable "region" {
  description = "Where everything runs: the same region as the KMS signing keys (docs/kms-signer.md)."
  type        = string
  default     = "ap-southeast-2"
}

variable "name" {
  description = "Prefix for every resource name."
  type        = string
  default     = "octap-staging"
}

variable "vpc_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

variable "monthly_budget_usd" {
  description = "The budget alert fires at 80% of this (actual) and 100% (forecast)."
  type        = number
  default     = 120
}

variable "budget_alert_emails" {
  description = "Who gets the budget alerts. Set in terraform.tfvars (not committed)."
  type        = list(string)
}

variable "log_retention_days" {
  type    = number
  default = 30
}

variable "image_tag" {
  description = <<-EOT
    The first image the tasks run, a commit SHA pushed to ECR: only seeds the deployed-tag parameter
    (deploy.tf). After that the deploy pipeline sets the tag, and changing this does nothing.
  EOT
  type        = string
  default     = null
}

variable "deploy_branch" {
  description = "The only branch whose pushes deploy: the deploy role trusts nothing else (OCT-322)."
  type        = string
  default     = "main"
}

variable "db_password_version" {
  description = "Bump to give the database a new random password (and DATABASE_URL with it)."
  type        = number
  default     = 1
}

variable "domain" {
  description = "The Cloudflare zone the public addresses live in (api.<domain>)."
  type        = string
  default     = "octap.biz"
}

variable "console_google_client_id" {
  description = "The Google OAuth client id console sign-in verifies against (public, not a secret). Set in terraform.tfvars."
  type        = string
}

variable "evidence_drive_picker_api_key" {
  description = "The Google Picker browser key the console uses to choose a Drive folder (restricted to the console's sites and the Picker and Drive APIs; public, not a secret). Empty: Owners can only save to their My Drive. Set in terraform.tfvars."
  type        = string
  default     = ""
}

variable "api_feature_secrets" {
  description = <<-EOT
    The API's optional feature secrets (secrets.tf) to pass to it. A task can't start while a
    secret it names has no value, so add a name only after its value is set (infra/README.md).
    Each one left out only turns its feature off (503).
  EOT
  type        = list(string)
  default     = []
  validation {
    condition = alltrue([
      for s in var.api_feature_secrets :
      contains(["CONSOLE_GOOGLE_CLIENT_SECRET", "CUSTOMER_TOKEN_SIGNING_KEY", "EKYC_SERVICE_KEY", "ENOKI_API_KEY", "EVIDENCE_DRIVE_TOKEN_KEY", "MCP_OAUTH_SIGNING_KEY", "MEMBER_PORTAL_TOKEN_SIGNING_KEY", "OPENAI_API_KEY", "ORGANIZATION_IDENTITY_ENCRYPTION_KEY", "ORGANIZATION_IDENTITY_LOOKUP_KEY", "ORGANIZATION_IDENTITY_PREVIOUS_KEYS", "OTP_CODE_KEY", "OUTBOUND_EMAIL_KEY", "RECEIPT_LINK_KEY", "SEPAY_WEBHOOK_SECRET", "SMTP_PASSWORD"], s)
    ])
    error_message = "Each entry must be one of the API's feature secrets: CONSOLE_GOOGLE_CLIENT_SECRET, CUSTOMER_TOKEN_SIGNING_KEY, EKYC_SERVICE_KEY, ENOKI_API_KEY, EVIDENCE_DRIVE_TOKEN_KEY, MCP_OAUTH_SIGNING_KEY, MEMBER_PORTAL_TOKEN_SIGNING_KEY, OPENAI_API_KEY, ORGANIZATION_IDENTITY_ENCRYPTION_KEY, ORGANIZATION_IDENTITY_LOOKUP_KEY, ORGANIZATION_IDENTITY_PREVIOUS_KEYS, OTP_CODE_KEY, OUTBOUND_EMAIL_KEY, RECEIPT_LINK_KEY, SEPAY_WEBHOOK_SECRET, SMTP_PASSWORD."
  }
}

variable "openai_model" {
  description = "The OpenAI model the dashboard assistant uses (OCT-308). Empty leaves the assistant off (503), like a missing OPENAI_API_KEY."
  type        = string
  default     = ""
}

variable "sepay_bank_account" {
  description = <<-EOT
    The bank account Owners pay license orders into (OCT-330), as SePay lists it: in Test mode the
    number SePay gave the test account. Public (it is on every QR). Empty leaves license payments off
    (503), like a missing SEPAY_WEBHOOK_SECRET.
  EOT
  type        = string
  default     = ""
}

variable "sepay_bank_code" {
  description = "That account's bank, as SePay's QR expects it (e.g. MBBank). Empty with the account."
  type        = string
  default     = ""
}

variable "smtp_user" {
  description = <<-EOT
    The SMTP login Core sends email with: a Gmail address (with an App Password as the SMTP_PASSWORD
    secret), or a provider's user such as Resend's "resend" (with its API key as SMTP_PASSWORD).
    Not secret. Empty keeps email off: codes stay test messages and invitations are shared by link.
    Email also needs SMTP_PASSWORD, and OUTBOUND_EMAIL_KEY for invitations, in api_feature_secrets
    and worker_feature_secrets.
  EOT
  type        = string
  default     = ""
}

variable "smtp_host" {
  description = "The SMTP server, e.g. smtp.resend.com. Default Gmail's."
  type        = string
  default     = "smtp.gmail.com"
}

variable "smtp_port" {
  description = "The SMTP port (STARTTLS on 587)."
  type        = string
  default     = "587"
}

variable "mail_from" {
  description = <<-EOT
    The sender, like "OctaP <no-reply@octap.biz>": with a provider such as Resend, an address on a
    domain verified there. Empty uses smtp_user (a Gmail address).
  EOT
  type        = string
  default     = ""
}

variable "support_email" {
  description = <<-EOT
    Where a business writes when it thinks OctaP's suspension of it is a mistake (OCT-439): Core's
    OCTAP_SUPPORT_EMAIL, shown on the console banner, in the suspension webhooks and in the Owner's
    email. Not secret. Empty falls back to smtp_user when that is an email address (Gmail); otherwise,
    or with both empty, the team is told to contact OctaP.
  EOT
  type        = string
  default     = ""
}

variable "verification_review_email" {
  description = <<-EOT
    Where a business emails its papers, with the organization's ID, for a System Admin to verify it
    by hand: Core's VERIFICATION_REVIEW_EMAIL, shown on the console once eKYC's tries are used up.
    Not secret. Empty: the console says the address isn't set up.
  EOT
  type        = string
  default     = ""
}

variable "worker_feature_secrets" {
  description = <<-EOT
    The main worker's optional secrets (secrets.tf) to pass to it, like api_feature_secrets for the
    API: add a name only after its value is set (infra/README.md). Each one left out only turns its
    job off.
  EOT
  type        = list(string)
  default     = []
  validation {
    condition = alltrue([
      for s in var.worker_feature_secrets : contains(["CONSOLE_GOOGLE_CLIENT_SECRET", "EVIDENCE_DRIVE_TOKEN_KEY", "OUTBOUND_EMAIL_KEY", "SEPAY_API_TOKEN", "SMTP_PASSWORD", "WALRUS_CONSOLE_API_KEY"], s)
    ])
    error_message = "Each entry must be one of the worker's feature secrets: CONSOLE_GOOGLE_CLIENT_SECRET, EVIDENCE_DRIVE_TOKEN_KEY, OUTBOUND_EMAIL_KEY, SEPAY_API_TOKEN, SMTP_PASSWORD, WALRUS_CONSOLE_API_KEY."
  }
}

variable "walrus_console_bucket_id" {
  description = "The Walrus Console private folder the worker copies each sealed evidence bundle to (OCT-77). Not secret. Empty keeps the copy off; it also needs WALRUS_CONSOLE_API_KEY in worker_feature_secrets."
  type        = string
  default     = ""
}

variable "walrus_console_network" {
  description = "The Walrus Console's network: mainnet or testnet. Empty keeps Core's default (mainnet)."
  type        = string
  default     = ""
  validation {
    condition     = contains(["", "mainnet", "testnet"], var.walrus_console_network)
    error_message = "walrus_console_network must be empty, mainnet or testnet."
  }
}

variable "sepay_api_base_url" {
  description = "SePay's API for reconciliation (OCT-330). Empty uses live (https://userapi.sepay.vn/v2); https://userapi-sandbox.sepay.vn/v2 with a Test mode token."
  type        = string
  default     = ""
}

variable "sepay_reconcile_interval_ms" {
  description = "How often the main worker reconciles with SePay, in ms (OCT-330). Empty keeps Core's default, once a day; a demo on Test mode may use 60000."
  type        = string
  default     = ""
  validation {
    condition     = can(regex("^([0-9]+)?$", var.sepay_reconcile_interval_ms))
    error_message = "A whole number of milliseconds, or empty."
  }
}

variable "db_tunnel_enabled" {
  description = "Runs the SSM tunnel host to reach Postgres from a laptop (db-tunnel.tf). About $10 a month while on, off the free plan."
  type        = bool
  default     = false
}

# --- Discord slash command (OCT-356) ---------------------------------------------------------------
# None of these is secret: Discord publishes the application's public key so anyone can check its
# signatures, and ids are not credentials. The bot token never goes here (discord/register.mjs).

variable "discord_application_id" {
  description = "The Discord application's id. Empty: no slash command."
  type        = string
  default     = ""
  validation {
    condition     = can(regex("^([0-9]{17,20})?$", var.discord_application_id))
    error_message = "A Discord id (17 to 20 digits), or empty."
  }
}

variable "discord_public_key" {
  description = "The application's public key (General Information in the developer portal), to check Discord's signatures."
  type        = string
  default     = ""
  validation {
    condition     = can(regex("^([0-9a-f]{64})?$", var.discord_public_key))
    error_message = "64 hex characters, or empty."
  }
}

variable "discord_guild_id" {
  description = "The OctaP Discord server's id: the slash command refuses calls from anywhere else."
  type        = string
  default     = ""
  validation {
    condition     = can(regex("^([0-9]{17,20})?$", var.discord_guild_id))
    error_message = "A Discord id (17 to 20 digits), or empty."
  }
}

variable "discord_allowed_user_ids" {
  description = "Discord users who may /infra start and stop. Anyone in the server may run status."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for id in var.discord_allowed_user_ids : can(regex("^[0-9]{17,20}$", id))])
    error_message = "Each one a Discord user id (17 to 20 digits)."
  }
}

variable "discord_allowed_role_id" {
  description = "A Discord role whose members may /infra start and stop, besides the listed users. Empty: none."
  type        = string
  default     = ""
  validation {
    condition     = can(regex("^([0-9]{17,20})?$", var.discord_allowed_role_id))
    error_message = "A Discord role id (17 to 20 digits), or empty."
  }
}

variable "ekyc_enabled" {
  description = <<-EOT
    Runs the eKYC service (ekyc.tf). Turn it on only once an image is in the octap-ekyc repository,
    `ekyc_image_tag` names it, and EKYC_SERVICE_KEY has a value (infra/README.md).
  EOT
  type        = bool
  default     = false
}

variable "ekyc_image_tag" {
  description = "The first octap-ekyc image the service runs: only seeds /<name>/ekyc-image-tag. After that infra/deploy-ekyc.sh sets it."
  type        = string
  default     = "unset"
}

variable "identity_alert_emails" {
  description = <<-EOT
    Who gets Core's identity alerts by email: a System Admin's unusual looks at eKYC photos or
    certificates, and identity files the retention sweep left past their time. Sent by the worker
    through the email queue, so it also needs email set up (smtp_user, SMTP_PASSWORD and
    OUTBOUND_EMAIL_KEY in worker_feature_secrets). Empty: the alerts show in the admin console only.
  EOT
  type        = list(string)
  default     = []
}
