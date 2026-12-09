# The remote MCP server (OCT-307): `octap-mcp serve-http` at https://mcp.octap.biz/mcp, behind the
# same load balancer as the API, picked by host name. It keeps no data: each request carries the
# console user's MCP token, which it checks with Core, and it calls Core as that user.
#
# Sign-in happens on Core (MCP_OAUTH_ISSUER_URL, api.tf): this server only points MCP hosts at it.
# It refuses a request whose Host isn't mcp.octap.biz (403 invalid_host, a DNS-rebinding guard),
# so the load balancer must pass the original Host, which an ALB does.

locals {
  mcp_domain = "mcp.${var.domain}"
  mcp_port   = 4100
  # Exact: it is the audience of every MCP token Core issues for this server.
  mcp_public_url = "https://${local.mcp_domain}"
}

# --- Certificate: its own, added to the HTTPS listener (SNI), so the API's stays as it is.

resource "aws_acm_certificate" "mcp" {
  domain_name       = local.mcp_domain
  validation_method = "DNS"
  lifecycle {
    create_before_destroy = true
  }
}

resource "cloudflare_dns_record" "mcp_certificate_validation" {
  for_each = {
    for o in aws_acm_certificate.mcp.domain_validation_options : o.domain_name => o
  }
  zone_id = data.cloudflare_zone.main.id
  name    = trimsuffix(each.value.resource_record_name, ".")
  type    = each.value.resource_record_type
  content = trimsuffix(each.value.resource_record_value, ".")
  ttl     = 60
  proxied = false
}

resource "aws_acm_certificate_validation" "mcp" {
  certificate_arn         = aws_acm_certificate.mcp.arn
  validation_record_fqdns = [for r in aws_acm_certificate.mcp.domain_validation_options : r.resource_record_name]
  depends_on              = [cloudflare_dns_record.mcp_certificate_validation]
}

resource "aws_lb_listener_certificate" "mcp" {
  listener_arn    = aws_lb_listener.https.arn
  certificate_arn = aws_acm_certificate_validation.mcp.certificate_arn
}

# DNS only, like the API: Cloudflare's proxy would cut a tool's event stream at 100 seconds.
resource "cloudflare_dns_record" "mcp" {
  zone_id = data.cloudflare_zone.main.id
  name    = local.mcp_domain
  type    = "CNAME"
  content = aws_lb.public.dns_name
  ttl     = 300
  proxied = false
}

# --- Routing: mcp.octap.biz goes to the mcp tasks, everything else to the API (the default).

resource "aws_vpc_security_group_egress_rule" "load_balancer_to_mcp" {
  security_group_id            = aws_security_group.load_balancer.id
  referenced_security_group_id = aws_security_group.tasks.id
  ip_protocol                  = "tcp"
  from_port                    = local.mcp_port
  to_port                      = local.mcp_port
}

resource "aws_vpc_security_group_ingress_rule" "tasks_from_load_balancer_mcp" {
  security_group_id            = aws_security_group.tasks.id
  referenced_security_group_id = aws_security_group.load_balancer.id
  ip_protocol                  = "tcp"
  from_port                    = local.mcp_port
  to_port                      = local.mcp_port
}

resource "aws_lb_target_group" "mcp" {
  name                 = "${var.name}-mcp"
  port                 = local.mcp_port
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.main.id
  deregistration_delay = 30

  # The load balancer's checks carry the task's IP as Host, which the server refuses with 403
  # (invalid_host) before anything else: that answer is the sign that it's up. It has no separate
  # health route.
  health_check {
    path                = "/mcp"
    matcher             = "403"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener_rule" "mcp" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 10

  condition {
    host_header {
      values = [local.mcp_domain]
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.mcp.arn
  }
}

# --- The mcp service: no secrets, no AWS permissions beyond starting (the execution role).

resource "aws_ecs_task_definition" "mcp" {
  family                   = "${var.name}-mcp"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.task_execution.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name         = "mcp"
    image        = local.image
    essential    = true
    command      = ["node", "ts-sdks/packages/mcp/dist/cli.js", "serve-http"]
    portMappings = [{ containerPort = local.mcp_port, protocol = "tcp" }]
    environment = [
      { name = "OCTAP_API_URL", value = "https://${local.api_domain}" },
      { name = "OCTAP_MCP_PUBLIC_URL", value = local.mcp_public_url },
      { name = "OCTAP_MCP_HOST", value = "0.0.0.0" },
      { name = "OCTAP_MCP_PORT", value = tostring(local.mcp_port) },
      # Answers link to the Business console's pages (the same origin `CONSOLE_ORIGINS` names in api.tf).
      { name = "OCTAP_CONSOLE_URL", value = "https://dash.${var.domain}" },
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.process["mcp"].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "mcp"
      }
    }
  }])
}

resource "aws_ecs_service" "mcp" {
  name                              = "mcp"
  cluster                           = aws_ecs_cluster.core.id
  task_definition                   = aws_ecs_task_definition.mcp.arn
  desired_count                     = local.service_counts["mcp"]
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 30

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.mcp.arn
    container_name   = "mcp"
    container_port   = local.mcp_port
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  depends_on = [aws_lb_listener_rule.mcp]

  # Staging's power switch (power.tf) sets the count; an apply must not undo a stop.
  lifecycle {
    ignore_changes = [desired_count]
  }
}
