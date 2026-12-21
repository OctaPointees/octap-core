# The public API (OCT-320): an application load balancer at https://api.octap.biz in front of the
# `api` ECS service. DNS stays in Cloudflare, DNS only (not proxied): Cloudflare's proxy cuts a
# response at 100 seconds, which would end the console's event stream and the assistant's answers.

locals {
  api_domain = "api.${var.domain}"
  api_port   = 3000
}

data "cloudflare_zone" "main" {
  filter = {
    name = var.domain
  }
}

# --- Certificate ------------------------------------------------------------------------------

resource "aws_acm_certificate" "api" {
  domain_name       = local.api_domain
  validation_method = "DNS"
  lifecycle {
    create_before_destroy = true
  }
}

resource "cloudflare_dns_record" "api_certificate_validation" {
  for_each = {
    for o in aws_acm_certificate.api.domain_validation_options : o.domain_name => o
  }
  zone_id = data.cloudflare_zone.main.id
  name    = trimsuffix(each.value.resource_record_name, ".")
  type    = each.value.resource_record_type
  content = trimsuffix(each.value.resource_record_value, ".")
  ttl     = 60
  proxied = false
}

resource "aws_acm_certificate_validation" "api" {
  certificate_arn         = aws_acm_certificate.api.arn
  validation_record_fqdns = [for r in aws_acm_certificate.api.domain_validation_options : r.resource_record_name]
  depends_on              = [cloudflare_dns_record.api_certificate_validation]
}

# --- Load balancer ----------------------------------------------------------------------------

resource "aws_security_group" "load_balancer" {
  name        = "${var.name}-load-balancer"
  description = "Public load balancer: HTTP and HTTPS from anywhere, out to the Core tasks only"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${var.name}-load-balancer" }
}

resource "aws_vpc_security_group_ingress_rule" "load_balancer_http" {
  security_group_id = aws_security_group.load_balancer.id
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "load_balancer_https" {
  security_group_id = aws_security_group.load_balancer.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "load_balancer_to_api" {
  security_group_id            = aws_security_group.load_balancer.id
  referenced_security_group_id = aws_security_group.tasks.id
  ip_protocol                  = "tcp"
  from_port                    = local.api_port
  to_port                      = local.api_port
}

# The only inbound rule the tasks have: the API port, from the load balancer.
resource "aws_vpc_security_group_ingress_rule" "tasks_from_load_balancer" {
  security_group_id            = aws_security_group.tasks.id
  referenced_security_group_id = aws_security_group.load_balancer.id
  ip_protocol                  = "tcp"
  from_port                    = local.api_port
  to_port                      = local.api_port
}

resource "aws_lb" "public" {
  name               = var.name
  load_balancer_type = "application"
  security_groups    = [aws_security_group.load_balancer.id]
  subnets            = aws_subnet.public[*].id
  # The console's event stream sends a heartbeat every 20 s; the assistant can be quiet longer
  # while a model thinks. 5 minutes keeps both open.
  idle_timeout               = 300
  drop_invalid_header_fields = true
}

resource "aws_lb_target_group" "api" {
  name        = "${var.name}-api"
  port        = local.api_port
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id
  # Long enough for an in-flight request to finish on a deploy, short enough not to stall it.
  deregistration_delay = 30

  # /health checks Postgres and Redis too: 503 when either is down, 200 when only Sui is.
  health_check {
    path                = "/health"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.public.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "redirect"
    redirect {
      protocol    = "HTTPS"
      port        = "443"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.public.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = aws_acm_certificate_validation.api.certificate_arn
  # api.octap.biz by default; mcp.octap.biz has its own certificate and host rule (mcp.tf).
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}

resource "cloudflare_dns_record" "api" {
  zone_id = data.cloudflare_zone.main.id
  name    = local.api_domain
  type    = "CNAME"
  content = aws_lb.public.dns_name
  ttl     = 300
  proxied = false
}

# --- The api service --------------------------------------------------------------------------

resource "aws_ecs_task_definition" "api" {
  family                   = "${var.name}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.task_execution.arn
  # Its AWS credential: read access to the exports bucket only (exports.tf).
  task_role_arn = aws_iam_role.api.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name      = "api"
    image     = local.image
    essential = true
    # The image's default command: node api/dist/main.js.
    portMappings = [{ containerPort = local.api_port, protocol = "tcp" }]
    environment = concat([
      { name = "API_HOST", value = "0.0.0.0" },
      { name = "API_PORT", value = tostring(local.api_port) },
      # One hop: the load balancer. Rate limits then see the client's address, not its.
      { name = "TRUSTED_PROXY_HOPS", value = "1" },
      { name = "SUI_NETWORK", value = "testnet" },
      { name = "REDIS_URL", value = "rediss://${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379" },
      { name = "CONSOLE_GOOGLE_CLIENT_ID", value = var.console_google_client_id },
      # Owners' own copies in Google Drive use the same client: they also need CONSOLE_GOOGLE_CLIENT_SECRET
      # and EVIDENCE_DRIVE_TOKEN_KEY in api_feature_secrets (and worker_feature_secrets); until then the
      # console says saving to Google Drive is not available. Google redirects to PUBLIC_API_URL below.
      # Google's folder picker, for choosing a folder or a company's shared drive: a browser key, not a
      # secret. Empty: Owners can only save to their My Drive.
      { name = "EVIDENCE_DRIVE_PICKER_API_KEY", value = var.evidence_drive_picker_api_key },
      # The consoles call this API from their own hosts, on the same site: only they may send the console
      # session cookie (OCT-432). That includes the internal OTP site (System Admins, /v1/platform). A
      # *.pages.dev preview is another site, so it signs in with Google each load.
      { name = "CONSOLE_ORIGINS", value = "https://dash.${var.domain},https://admin.${var.domain},https://otp.internal.${var.domain}" },
      # Customer sign-in (OCT-394) uses the same Google client as the console, so it must also be
      # registered in OctaP's Enoki app. It needs CUSTOMER_TOKEN_SIGNING_KEY in api_feature_secrets.
      { name = "CUSTOMER_GOOGLE_CLIENT_ID", value = var.console_google_client_id },
      # The member portal (me.octap.biz) and its public receipts: the only pages that may receive a
      # member portal session. Needs MEMBER_PORTAL_TOKEN_SIGNING_KEY, and RECEIPT_LINK_KEY for receipt
      # links, in api_feature_secrets; until then portal sign-in answers 503.
      { name = "MEMBER_PORTAL_ORIGINS", value = "https://me.${var.domain}" },
      # MCP sign-in (OCT-307): Core is the OAuth issuer the MCP server sends hosts to. It also needs
      # MCP_OAUTH_SIGNING_KEY in api_feature_secrets; until then, sign-in answers 503.
      { name = "MCP_OAUTH_ISSUER_URL", value = "https://${local.api_domain}" },
      # CSV export download links point here (POST .../exports).
      { name = "PUBLIC_API_URL", value = "https://${local.api_domain}" },
      # Background exports (OCT-402): the API signs 60-second download URLs for the worker's files.
      { name = "EXPORTS_BUCKET", value = aws_s3_bucket.exports.bucket },
      { name = "AWS_REGION", value = var.region },
      # eKYC photos and certificates, sealed by Core, in their own bucket (identity-files.tf).
      { name = "IDENTITY_FILES_BUCKET", value = aws_s3_bucket.identity_files.bucket },
      # Campaign pictures, served by Core under PUBLIC_API_URL (campaign-images.tf).
      { name = "CAMPAIGN_IMAGES_BUCKET", value = aws_s3_bucket.campaign_images.bucket },
      # The MCP server the dashboard assistant's model calls (mcp.tf).
      { name = "OCTAP_MCP_PUBLIC_URL", value = local.mcp_public_url },
      ],
      # License payments (OCT-330): the account orders are paid into. Left out until it is set, so
      # the feature answers 503 instead of a QR to nowhere.
      var.sepay_bank_account == "" ? [] : [
        { name = "SEPAY_BANK_ACCOUNT", value = var.sepay_bank_account },
        { name = "SEPAY_BANK_CODE", value = var.sepay_bank_code },
      ],
      # The dashboard assistant's model (OCT-308). Left out until it is set: the assistant answers 503.
      # It also needs OPENAI_API_KEY in api_feature_secrets.
      var.openai_model == "" ? [] : [
        { name = "OPENAI_MODEL", value = var.openai_model },
      ],
      # Email over SMTP (local.smtp_environment): on once smtp_user is set and SMTP_PASSWORD is
      # in api_feature_secrets. Invitation emails also need OUTBOUND_EMAIL_KEY there; they link to the
      # business console.
      local.email_enabled ? concat(local.smtp_environment, [
        { name = "BUSINESS_CONSOLE_URL", value = "https://dash.${var.domain}" },
      ]) : [],
      # Whom a suspended business writes to (OCT-439): the console banner and suspension webhooks.
      local.support_environment,
      # Where a business emails its papers for a System Admin to verify it by hand once eKYC's tries
      # are used up. Left out until it is set: the console says it isn't set up.
      var.verification_review_email == "" ? [] : [
        { name = "VERIFICATION_REVIEW_EMAIL", value = var.verification_review_email },
      ],
      # One-time codes (OCT-423): with email on, email codes are emailed (smtp) and SMS codes are still
      # kept as test messages; without it, every code is (mock). The internal-otp site lists every code
      # either way, emailed ones marked as sent. On once
      # OTP_CODE_KEY is in api_feature_secrets; until then, codes answer 503. Mock is refused on mainnet.
      contains(var.api_feature_secrets, "OTP_CODE_KEY") ? [
        { name = "OTP_DELIVERY", value = local.email_enabled ? "smtp" : "mock" },
      ] : [],
      # Identity verification (eKYC) of the person behind a new organization: the internal service
      # (ekyc.tf). Only once it runs and the API has its key; until then verification answers 503 and
      # new organizations wait for a System Admin.
      var.ekyc_enabled && contains(var.api_feature_secrets, "EKYC_SERVICE_KEY") ? [
        { name = "EKYC_URL", value = local.ekyc_url },
    ] : [])
    # A task can't start while a secret it names has no value, so only the ones already set are
    # named here: DATABASE_URL always, the others once filled in (var.api_feature_secrets).
    secrets = [
      for name in concat(["DATABASE_URL"], var.api_feature_secrets) : {
        name      = name
        valueFrom = aws_secretsmanager_secret.core[name].arn
      }
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.process["api"].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "api"
      }
    }
  }])
}

resource "aws_ecs_service" "api" {
  name            = "api"
  cluster         = aws_ecs_cluster.core.id
  task_definition = aws_ecs_task_definition.api.arn
  desired_count   = local.service_counts["api"]
  launch_type     = "FARGATE"
  # Boot (Nest, the first Postgres and Redis connections) before the first health check counts.
  health_check_grace_period_seconds = 60

  # Public subnets with a public address and no NAT: the task pulls its image and reaches Sui,
  # Enoki and Google directly. Inbound, the tasks group accepts the load balancer only.
  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = local.api_port
  }

  # A new version that never turns healthy is rolled back to the last one that did.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  depends_on = [aws_lb_listener.https]

  # Staging's power switch (power.tf) sets the count; an apply must not undo a stop.
  lifecycle {
    ignore_changes = [desired_count]
  }
}
