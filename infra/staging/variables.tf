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

variable "customer_google_client_id" {
  description = <<-EOT
    The Google OAuth client customers sign in with on Core's hosted sign-in page (OCT-394): the one
    registered in OctaP's Enoki app, with https://<api domain> as its only authorized JavaScript origin.
    Public, not a secret. Empty leaves customer sign-in answering 503.
  EOT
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
      contains(["CUSTOMER_TOKEN_SIGNING_KEY", "ENOKI_API_KEY", "MCP_OAUTH_SIGNING_KEY", "OPENAI_API_KEY", "ORGANIZATION_IDENTITY_ENCRYPTION_KEY", "SEPAY_WEBHOOK_SECRET"], s)
    ])
    error_message = "Each entry must be one of the API's feature secrets: CUSTOMER_TOKEN_SIGNING_KEY, ENOKI_API_KEY, MCP_OAUTH_SIGNING_KEY, OPENAI_API_KEY, ORGANIZATION_IDENTITY_ENCRYPTION_KEY, SEPAY_WEBHOOK_SECRET."
  }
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

variable "worker_feature_secrets" {
  description = <<-EOT
    The main worker's optional secrets (secrets.tf) to pass to it, like api_feature_secrets for the
    API: add a name only after its value is set (infra/README.md). Each one left out only turns its
    job off.
  EOT
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for s in var.worker_feature_secrets : contains(["SEPAY_API_TOKEN"], s)])
    error_message = "Each entry must be one of the worker's feature secrets: SEPAY_API_TOKEN."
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
