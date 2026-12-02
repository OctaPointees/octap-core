# Background CSV exports (OCT-402): files over the streaming limit, which the worker writes and the API
# links to for a minute at a time. They hold members' personal data, so the bucket is private, encrypted
# with its own key, TLS only and unversioned, and keeps a file a day.
#
# - worker (WORKER_JOBS=all) writes: s3:PutObject and the multipart calls, under exports/ only.
# - api reads: s3:GetObject under exports/ only, to sign the 60-second download URL. It's the API's
#   first AWS permission, so this file gives the API task a role of its own.
# - The key's own policy lets the account manage it (the default); these two roles' IAM policies are
#   the only grants to use it.

resource "aws_kms_key" "exports" {
  description             = "${var.name} CSV export files"
  enable_key_rotation     = true
  deletion_window_in_days = 7
}

resource "aws_kms_alias" "exports" {
  name          = "alias/${var.name}-exports"
  target_key_id = aws_kms_key.exports.key_id
}

resource "aws_s3_bucket" "exports" {
  # Bucket names are global: the account id keeps this one ours.
  bucket = "${var.name}-exports-${data.aws_caller_identity.current.account_id}"
}

resource "aws_s3_bucket_public_access_block" "exports" {
  bucket                  = aws_s3_bucket.exports.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ACLs off: only IAM decides who reads.
resource "aws_s3_bucket_ownership_controls" "exports" {
  bucket = aws_s3_bucket.exports.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "exports" {
  bucket = aws_s3_bucket.exports.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.exports.arn
    }
    bucket_key_enabled = true
  }
}

# Versioning is never turned on (no aws_s3_bucket_versioning): an old copy of personal data must not
# outlive the lifecycle rule.
resource "aws_s3_bucket_lifecycle_configuration" "exports" {
  bucket = aws_s3_bucket.exports.id
  rule {
    id     = "delete-exports-after-a-day"
    status = "Enabled"
    filter {
      prefix = "exports/"
    }
    expiration {
      days = 1
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

data "aws_iam_policy_document" "exports_bucket" {
  statement {
    sid     = "TlsOnly"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.exports.arn,
      "${aws_s3_bucket.exports.arn}/*",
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

resource "aws_s3_bucket_policy" "exports" {
  bucket = aws_s3_bucket.exports.id
  policy = data.aws_iam_policy_document.exports_bucket.json
  # The public access block first, so this policy is never judged before it applies.
  depends_on = [aws_s3_bucket_public_access_block.exports]
}

# The API task's role (until now it had none: no AWS calls).
resource "aws_iam_role" "api" {
  name               = "${var.name}-api"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

data "aws_iam_policy_document" "api_exports" {
  statement {
    sid       = "ReadExports"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.exports.arn}/exports/*"]
  }
  statement {
    sid       = "DecryptExports"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.exports.arn]
  }
}

resource "aws_iam_role_policy" "api_exports" {
  name   = "exports-read"
  role   = aws_iam_role.api.id
  policy = data.aws_iam_policy_document.api_exports.json
}

data "aws_iam_policy_document" "worker_exports" {
  statement {
    sid = "WriteExports"
    actions = [
      "s3:PutObject",
      "s3:AbortMultipartUpload",
      "s3:ListMultipartUploadParts",
    ]
    resources = ["${aws_s3_bucket.exports.arn}/exports/*"]
  }
  statement {
    sid       = "EncryptExports"
    actions   = ["kms:GenerateDataKey", "kms:Decrypt"]
    resources = [aws_kms_key.exports.arn]
  }
}

# Only the worker that runs export jobs (WORKER_JOBS=all), not org-worker.
resource "aws_iam_role_policy" "worker_exports" {
  name   = "exports-write"
  role   = aws_iam_role.worker["worker"].id
  policy = data.aws_iam_policy_document.worker_exports.json
}
