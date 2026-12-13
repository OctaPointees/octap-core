# Core's secrets (OCT-319). Terraform creates each secret; DATABASE_URL's value comes from
# data.tf (write-only), every other value is set by hand (infra/README.md). No value is ever in
# these files, terraform.tfvars or state. Settings that are not secret (REDIS_URL, KMS key ids,
# the Google client id) are plain task settings instead.
locals {
  secret_names = toset([
    "CONSOLE_GOOGLE_CLIENT_SECRET",
    "CUSTOMER_TOKEN_SIGNING_KEY",
    "DATABASE_URL",
    "EKYC_SERVICE_KEY",
    "ENOKI_API_KEY",
    "EVIDENCE_DRIVE_TOKEN_KEY",
    "MCP_OAUTH_SIGNING_KEY",
    "MEMBER_PORTAL_TOKEN_SIGNING_KEY",
    "OPENAI_API_KEY",
    "ORGANIZATION_IDENTITY_ENCRYPTION_KEY",
    "ORGANIZATION_IDENTITY_LOOKUP_KEY",
    "ORGANIZATION_IDENTITY_PREVIOUS_KEYS",
    "OTP_CODE_KEY",
    "OUTBOUND_EMAIL_KEY",
    "RECEIPT_LINK_KEY",
    "SEPAY_API_TOKEN",
    "SEPAY_WEBHOOK_SECRET",
    "SMTP_PASSWORD",
    "WALRUS_CONSOLE_API_KEY",
  ])
}

resource "aws_secretsmanager_secret" "core" {
  for_each = local.secret_names
  name     = "${var.name}/${each.key}"
  # The CCCD keys under their own KMS key (identity-files.tf); the rest under Secrets Manager's default.
  kms_key_id = startswith(each.key, "ORGANIZATION_IDENTITY_") ? aws_kms_key.identity_secret.arn : null
  # Staging: deleting a secret takes effect at once instead of after a 30-day wait.
  recovery_window_in_days = 0
}
