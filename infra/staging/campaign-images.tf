# Campaign pictures (covers and details), uploaded in the business console. Private, TLS only,
# SSE-S3, unversioned: Core alone reads and writes them and serves them to anyone with the link
# (`GET /v1/public/campaign-images/...`), only while the picture is still a campaign's.
#
# - api: puts, reads and deletes, under campaigns/ only. The worker never touches them.

resource "aws_s3_bucket" "campaign_images" {
  bucket = "${var.name}-campaign-images-${data.aws_caller_identity.current.account_id}"
}

resource "aws_s3_bucket_public_access_block" "campaign_images" {
  bucket                  = aws_s3_bucket.campaign_images.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "campaign_images" {
  bucket = aws_s3_bucket.campaign_images.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "campaign_images" {
  bucket = aws_s3_bucket.campaign_images.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

data "aws_iam_policy_document" "campaign_images_bucket" {
  statement {
    sid     = "TlsOnly"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.campaign_images.arn,
      "${aws_s3_bucket.campaign_images.arn}/*",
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

resource "aws_s3_bucket_policy" "campaign_images" {
  bucket     = aws_s3_bucket.campaign_images.id
  policy     = data.aws_iam_policy_document.campaign_images_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.campaign_images]
}

data "aws_iam_policy_document" "api_campaign_images" {
  statement {
    sid       = "CampaignImages"
    actions   = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.campaign_images.arn}/campaigns/*"]
  }
}

resource "aws_iam_role_policy" "api_campaign_images" {
  name   = "campaign-images"
  role   = aws_iam_role.api.id
  policy = data.aws_iam_policy_document.api_campaign_images.json
}
