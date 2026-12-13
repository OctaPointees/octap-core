# Identity files: eKYC photos kept for a System Admin's review (evidence/) and business registration
# certificates (certificates/). Core seals each file (AES-256-GCM, its own key) before it leaves, so the
# bucket only holds ciphertext; the bucket adds SSE-KMS with a key of its own. Private, TLS only,
# unversioned. Core deletes a file when its retention ends (VERIFICATION_EVIDENCE_RETENTION_DAYS,
# CERTIFICATE_FILE_RETENTION_DAYS); the lifecycle rules are the backstop if it fails to.
#
# - api: puts, reads and deletes, under evidence/ and certificates/ only.
# - worker (WORKER_JOBS=all, the retention sweep): deletes under the same prefixes.
#
# Also here: a customer-managed key for the CCCD encryption key's secret, and alarms on Core's
# identity log markers, emailed to var.budget_alert_emails.

resource "aws_kms_key" "identity_files" {
  description             = "${var.name} identity files (eKYC photos, registration certificates)"
  enable_key_rotation     = true
  deletion_window_in_days = 7
}

resource "aws_kms_alias" "identity_files" {
  name          = "alias/${var.name}-identity-files"
  target_key_id = aws_kms_key.identity_files.key_id
}

resource "aws_s3_bucket" "identity_files" {
  bucket = "${var.name}-identity-files-${data.aws_caller_identity.current.account_id}"
}

resource "aws_s3_bucket_public_access_block" "identity_files" {
  bucket                  = aws_s3_bucket.identity_files.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "identity_files" {
  bucket = aws_s3_bucket.identity_files.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "identity_files" {
  bucket = aws_s3_bucket.identity_files.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.identity_files.arn
    }
    bucket_key_enabled = true
  }
}

# Never versioned: a deleted photo must not live on as an old version.
resource "aws_s3_bucket_lifecycle_configuration" "identity_files" {
  bucket = aws_s3_bucket.identity_files.id
  rule {
    id     = "evidence-backstop"
    status = "Enabled"
    filter {
      prefix = "evidence/"
    }
    # VERIFICATION_EVIDENCE_RETENTION_DAYS (30) and a day.
    expiration {
      days = 31
    }
  }
  rule {
    id     = "certificates-backstop"
    status = "Enabled"
    filter {
      prefix = "certificates/"
    }
    # A company's review rarely takes long; a certificate kept past a year has been missed by the sweep.
    expiration {
      days = 400
    }
  }
}

data "aws_iam_policy_document" "identity_files_bucket" {
  statement {
    sid     = "TlsOnly"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.identity_files.arn,
      "${aws_s3_bucket.identity_files.arn}/*",
    ]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "identity_files" {
  bucket     = aws_s3_bucket.identity_files.id
  policy     = data.aws_iam_policy_document.identity_files_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.identity_files]
}

locals {
  identity_file_objects = [
    "${aws_s3_bucket.identity_files.arn}/evidence/*",
    "${aws_s3_bucket.identity_files.arn}/certificates/*",
  ]
}

data "aws_iam_policy_document" "api_identity_files" {
  statement {
    sid       = "IdentityFiles"
    actions   = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"]
    resources = local.identity_file_objects
  }
  statement {
    sid       = "IdentityFilesKey"
    actions   = ["kms:GenerateDataKey", "kms:Decrypt"]
    resources = [aws_kms_key.identity_files.arn]
  }
}

resource "aws_iam_role_policy" "api_identity_files" {
  name   = "identity-files"
  role   = aws_iam_role.api.id
  policy = data.aws_iam_policy_document.api_identity_files.json
}

data "aws_iam_policy_document" "worker_identity_files" {
  statement {
    sid       = "DeleteIdentityFiles"
    actions   = ["s3:DeleteObject"]
    resources = local.identity_file_objects
  }
}

resource "aws_iam_role_policy" "worker_identity_files" {
  name   = "identity-files-delete"
  role   = aws_iam_role.worker["worker"].id
  policy = data.aws_iam_policy_document.worker_identity_files.json
}

# The CCCD encryption key's secret (and the rotation's previous keys and lookup key) under a key of
# their own, so reading them takes a kms:Decrypt grant beyond secretsmanager:GetSecretValue, and each
# use is in CloudTrail. Secrets Manager uses it for versions written after it is set: put the current
# value again once (infra/README.md) so the stored version moves to it.
resource "aws_kms_key" "identity_secret" {
  description             = "${var.name} CCCD encryption key secret"
  enable_key_rotation     = true
  deletion_window_in_days = 7
}

resource "aws_kms_alias" "identity_secret" {
  name          = "alias/${var.name}-identity-secret"
  target_key_id = aws_kms_key.identity_secret.key_id
}

data "aws_iam_policy_document" "task_execution_identity_secret" {
  statement {
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.identity_secret.arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${var.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "task_execution_identity_secret" {
  name   = "decrypt-identity-secret"
  role   = aws_iam_role.task_execution.id
  policy = data.aws_iam_policy_document.task_execution_identity_secret.json
}

# Alarms on Core's log markers: [identity-alert] (a System Admin's unusual looks at identity files, also
# shown in the admin console) and [identity-retention] (the retention sweep failed).
resource "aws_sns_topic" "identity_alerts" {
  name = "${var.name}-identity-alerts"
}

resource "aws_sns_topic_subscription" "identity_alerts" {
  for_each  = toset(var.budget_alert_emails)
  topic_arn = aws_sns_topic.identity_alerts.arn
  protocol  = "email"
  endpoint  = each.value
}

locals {
  identity_alarms = {
    reads     = { group = "api", pattern = "\"[identity-alert]\"", what = "unusual looks at identity files" }
    retention = { group = "worker", pattern = "\"[identity-retention]\"", what = "the identity retention sweep failed" }
  }
}

resource "aws_cloudwatch_log_metric_filter" "identity" {
  for_each       = local.identity_alarms
  name           = "${var.name}-identity-${each.key}"
  log_group_name = aws_cloudwatch_log_group.process[each.value.group].name
  pattern        = each.value.pattern
  metric_transformation {
    name          = "identity-${each.key}"
    namespace     = "${var.name}/identity"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "identity" {
  for_each            = local.identity_alarms
  alarm_name          = "${var.name}-identity-${each.key}"
  alarm_description   = "Core: ${each.value.what}. Open the admin console's notifications."
  namespace           = "${var.name}/identity"
  metric_name         = "identity-${each.key}"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.identity_alerts.arn]
  depends_on          = [aws_cloudwatch_log_metric_filter.identity]
}
