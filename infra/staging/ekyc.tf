# The eKYC service (ekyc/): reads a CCCD, checks that the person is live and matches the card's
# portrait. Only Core calls it: it has no load balancer and no public name. Its tasks register in a
# private DNS namespace (Cloud Map), so inside the VPC it is http://ekyc.<name>.internal:8080, and its
# security group accepts that port from Core's tasks only. Every request but /health also needs
# EKYC_SERVICE_KEY as a bearer token.
#
# Off until `ekyc_enabled = true`: the service can't start before its image is in ECR and its key
# is set (infra/README.md, "The eKYC service").

locals {
  ekyc_port      = 8080
  ekyc_namespace = "${var.name}.internal"
  ekyc_url       = "http://ekyc.${local.ekyc_namespace}:${local.ekyc_port}"
  ekyc_image     = "${aws_ecr_repository.ekyc.repository_url}:${aws_ssm_parameter.ekyc_image_tag.insecure_value}"
}

# Its own repository: a Python image with its models, built from ekyc/, released on its own.
resource "aws_ecr_repository" "ekyc" {
  name                 = "octap-ekyc"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "ekyc" {
  repository = aws_ecr_repository.ekyc.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 10 images (enough to roll back)"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 10
      }
      action = { type = "expire" }
    }]
  })
}

# The deployed tag, written by infra/deploy-ekyc.sh; `ekyc_image_tag` only seeds it, like image_tag.
resource "aws_ssm_parameter" "ekyc_image_tag" {
  name           = "/${var.name}/ekyc-image-tag"
  description    = "The octap-ekyc image tag deployed to staging. Written by infra/deploy-ekyc.sh."
  type           = "String"
  insecure_value = var.ekyc_image_tag
  lifecycle {
    ignore_changes = [insecure_value]
  }
}

resource "aws_cloudwatch_log_group" "ekyc" {
  name              = "/octap/staging/ekyc"
  retention_in_days = var.log_retention_days
}

# --- Network: reachable from Core's tasks only.

resource "aws_security_group" "ekyc" {
  name        = "${var.name}-ekyc"
  description = "eKYC ECS tasks"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${var.name}-ekyc" }
}

resource "aws_vpc_security_group_ingress_rule" "ekyc_from_tasks" {
  security_group_id            = aws_security_group.ekyc.id
  referenced_security_group_id = aws_security_group.tasks.id
  ip_protocol                  = "tcp"
  from_port                    = local.ekyc_port
  to_port                      = local.ekyc_port
}

# Out: pulling the image (ECR), the key (Secrets Manager), logs. No NAT, like Core's tasks.
resource "aws_vpc_security_group_egress_rule" "ekyc_all" {
  security_group_id = aws_security_group.ekyc.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_service_discovery_private_dns_namespace" "internal" {
  name        = local.ekyc_namespace
  description = "Private names of staging's internal services"
  vpc         = aws_vpc.main.id
}

resource "aws_service_discovery_service" "ekyc" {
  name = "ekyc"
  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.internal.id
    routing_policy = "MULTIVALUE"
    dns_records {
      type = "A"
      ttl  = 10
    }
  }
  # ECS reports the container health check, so an unhealthy task leaves DNS.
  health_check_custom_config {}
}

# --- The service: no task role (it calls no AWS API), one secret.

resource "aws_ecs_task_definition" "ekyc" {
  family                   = "${var.name}-ekyc"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  # About 300 MB in use; a verification takes under a second of CPU. 2 GB is the least 1 vCPU allows.
  cpu                = 1024
  memory             = 2048
  execution_role_arn = aws_iam_role.task_execution.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name         = "ekyc"
    image        = local.ekyc_image
    essential    = true
    portMappings = [{ containerPort = local.ekyc_port, protocol = "tcp" }]
    secrets = [{
      name      = "EKYC_SERVICE_KEY"
      valueFrom = aws_secretsmanager_secret.core["EKYC_SERVICE_KEY"].arn
    }]
    # No load balancer, so the container's own check is what ECS and Cloud Map go by.
    healthCheck = {
      command     = ["CMD", "python", "-c", "import urllib.request,sys; sys.exit(0 if b'ok' in urllib.request.urlopen('http://127.0.0.1:${local.ekyc_port}/health', timeout=4).read() else 1)"]
      interval    = 15
      timeout     = 5
      retries     = 3
      startPeriod = 90
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.ekyc.name
        awslogs-region        = var.region
        awslogs-stream-prefix = "ekyc"
      }
    }
  }])
}

resource "aws_ecs_service" "ekyc" {
  count           = var.ekyc_enabled ? 1 : 0
  name            = "ekyc"
  cluster         = aws_ecs_cluster.core.id
  task_definition = aws_ecs_task_definition.ekyc.arn
  desired_count   = local.service_counts["ekyc"]
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.ekyc.id]
    assign_public_ip = true
  }

  service_registries {
    registry_arn = aws_service_discovery_service.ekyc.arn
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # Staging's power switch (power.tf) sets the count; an apply must not undo a stop.
  lifecycle {
    ignore_changes = [desired_count]
  }
}
