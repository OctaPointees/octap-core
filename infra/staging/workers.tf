# The two workers (OCT-321), each with only the signing key it needs (docs/kms-signer.md).
#
# - worker:     every job but organization setup: chain submission and reconciliation, the indexer,
#               webhooks, budget warnings, the sweeps. Signs with the issuer key only.
# - org-worker: organization setup, budget top-ups and earn-rate changes (WORKER_JOBS=org-setup),
#               the only jobs that sign with the program-admin key. It reads the issuer key's public
#               key, never signs with it: setup sends the new program's IssuerCap to that address.
#
# The task role is each one's AWS credential: no access keys anywhere. Neither listens on a port, so
# neither sits behind the load balancer.

# The keys exist already (imported, docs/kms-signer.md), outside Terraform: looked up, never managed.
data "aws_kms_alias" "issuer" {
  name = "alias/octap-testnet-issuer"
}

data "aws_kms_alias" "program_admin" {
  name = "alias/octap-testnet-program-admin"
}

locals {
  # SMTP (Gmail by default, any provider with smtp_host), for the API (codes, invitations tried at
  # once) and the worker (the email queue).
  smtp_environment = [
    { name = "SMTP_HOST", value = var.smtp_host },
    { name = "SMTP_PORT", value = var.smtp_port },
    { name = "SMTP_USER", value = var.smtp_user },
    { name = "MAIL_FROM", value = var.mail_from != "" ? var.mail_from : "OctaP <${var.smtp_user}>" },
  ]
  email_enabled = var.smtp_user != "" && contains(var.api_feature_secrets, "SMTP_PASSWORD")
  # OCTAP_SUPPORT_EMAIL (OCT-439), for the API and the main worker, which applies scheduled suspensions.
  # Falls back to smtp_user only when that is an address (Gmail); a provider's login (Resend's
  # "resend") is not one.
  support_email = var.support_email != "" ? var.support_email : (can(regex("@", var.smtp_user)) ? var.smtp_user : "")
  support_environment = local.support_email == "" ? [] : [
    { name = "OCTAP_SUPPORT_EMAIL", value = local.support_email },
  ]

  workers = {
    worker = {
      environment = concat([
        { name = "WORKER_JOBS", value = "all" },
        { name = "ORG_PROVISION_WORKER_ENABLED", value = "false" },
        # Background CSV exports (OCT-402): this worker writes them (exports.tf).
        { name = "EXPORTS_BUCKET", value = aws_s3_bucket.exports.bucket },
        # The retention sweep deletes identity files there (identity-files.tf).
        { name = "IDENTITY_FILES_BUCKET", value = aws_s3_bucket.identity_files.bucket },
        # Seals each organization's audit evidence on Sui (OCT-77), signed by the issuer key, which
        # holds the testnet octap_audit SealerCap (contracts/audit/DEPLOYMENTS.md).
        { name = "EVIDENCE_SEAL_ENABLED", value = "true" },
        # Saves each sealed period to the Owner's Google Drive, if they connected one: the console's
        # Google client, with CONSOLE_GOOGLE_CLIENT_SECRET and EVIDENCE_DRIVE_TOKEN_KEY in
        # worker_feature_secrets. Sealing never waits on it.
        { name = "CONSOLE_GOOGLE_CLIENT_ID", value = var.console_google_client_id },
        # Budget alert emails link the Owner to the program's budget in the business console.
        { name = "BUSINESS_CONSOLE_URL", value = "https://dash.${var.domain}" },
        ],
        # The encrypted copy of each sealed bundle in a Walrus Console private folder: on once the folder
        # is set here and WALRUS_CONSOLE_API_KEY is in worker_feature_secrets. Sealing never waits on it.
        var.walrus_console_bucket_id == "" ? [] : [{ name = "WALRUS_CONSOLE_BUCKET_ID", value = var.walrus_console_bucket_id }],
        # The Console's network; empty keeps Core's default (mainnet).
        var.walrus_console_network == "" ? [] : [{ name = "WALRUS_CONSOLE_NETWORK", value = var.walrus_console_network }],
        # License payment reconciliation (OCT-330): SePay's sandbox while staging uses Test mode.
        var.sepay_api_base_url == "" ? [] : [{ name = "SEPAY_API_BASE_URL", value = var.sepay_api_base_url }],
        # How often it runs; empty keeps Core's default (once a day).
        var.sepay_reconcile_interval_ms == "" ? [] : [{ name = "SEPAY_RECONCILE_INTERVAL_MS", value = var.sepay_reconcile_interval_ms }],
        # Sends queued email (invitations) and its retries: on with SMTP_PASSWORD and OUTBOUND_EMAIL_KEY
        # in worker_feature_secrets.
        var.smtp_user != "" && contains(var.worker_feature_secrets, "SMTP_PASSWORD") ? local.smtp_environment : [],
        # Emails identity alerts (unusual looks at identity files, files past their retention) through
        # that queue; empty keeps them in the admin console only.
        length(var.identity_alert_emails) == 0 ? [] : [{ name = "IDENTITY_ALERT_EMAIL", value = join(",", var.identity_alert_emails) }],
        # Whom a suspended business writes to (OCT-439): in the suspension events and emails.
        local.support_environment,
      )
      # Optional secrets, only once their value is set (var.worker_feature_secrets).
      secrets    = var.worker_feature_secrets
      sign       = [data.aws_kms_alias.issuer.target_key_arn]
      public_key = [data.aws_kms_alias.issuer.target_key_arn]
    }
    org-worker = {
      environment = [
        { name = "WORKER_JOBS", value = "org-setup" },
        { name = "ORG_PROVISION_WORKER_ENABLED", value = "true" },
        { name = "SUI_PROGRAM_ADMIN_KMS_KEY_ID", value = data.aws_kms_alias.program_admin.target_key_arn },
      ]
      secrets = []
      sign    = [data.aws_kms_alias.program_admin.target_key_arn]
      public_key = [
        data.aws_kms_alias.program_admin.target_key_arn,
        data.aws_kms_alias.issuer.target_key_arn,
      ]
    }
  }
}

resource "aws_iam_role" "worker" {
  for_each           = local.workers
  name               = "${var.name}-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

data "aws_iam_policy_document" "worker_kms" {
  for_each = local.workers

  statement {
    sid       = "Sign"
    actions   = ["kms:Sign"]
    resources = each.value.sign
  }

  statement {
    sid       = "PublicKey"
    actions   = ["kms:GetPublicKey", "kms:DescribeKey"]
    resources = each.value.public_key
  }
}

resource "aws_iam_role_policy" "worker_kms" {
  for_each = local.workers
  name     = "kms-signing"
  role     = aws_iam_role.worker[each.key].id
  policy   = data.aws_iam_policy_document.worker_kms[each.key].json
}

resource "aws_ecs_task_definition" "worker" {
  for_each                 = local.workers
  family                   = "${var.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.worker[each.key].arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name      = each.key
    image     = local.image
    essential = true
    command   = ["node", "api/dist/worker.js"]
    environment = concat([
      { name = "SUI_NETWORK", value = "testnet" },
      { name = "REDIS_URL", value = "rediss://${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379" },
      # The key ARN carries its region; AWS_REGION is for the SDK's other calls.
      { name = "AWS_REGION", value = var.region },
      { name = "SUI_ISSUER_KMS_KEY_ID", value = data.aws_kms_alias.issuer.target_key_arn },
    ], each.value.environment)
    # A task can't start while a secret it names has no value: DATABASE_URL always, the others once
    # filled in.
    secrets = [
      for name in concat(["DATABASE_URL"], each.value.secrets) : {
        name      = name
        valueFrom = aws_secretsmanager_secret.core[name].arn
      }
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.process[each.key].name
        awslogs-region        = var.region
        awslogs-stream-prefix = each.key
      }
    }
  }])
}

resource "aws_ecs_service" "worker" {
  for_each        = local.workers
  name            = each.key
  cluster         = aws_ecs_cluster.core.id
  task_definition = aws_ecs_task_definition.worker[each.key].arn
  desired_count   = local.service_counts[each.key]
  launch_type     = "FARGATE"

  # Public subnets with a public address and no NAT, as the api service: the task pulls its image
  # and reaches Sui and KMS directly. The tasks group accepts nothing a worker listens on.
  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = true
  }

  # A deploy stops the old task before starting the new one, so two copies of a job never overlap.
  # A worker has no traffic to drain; a minute without one only delays queued work.
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  # A version whose task keeps exiting (a bad setting fails at boot) is rolled back.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # Staging's power switch (power.tf) sets the count; an apply must not undo a stop.
  lifecycle {
    ignore_changes = [desired_count]
  }
}
