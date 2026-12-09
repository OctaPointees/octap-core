# Start, stop and status for staging (OCT-355): a Lambda (power/index.mjs) that scales the four
# services to 0 and stops RDS, and brings them back. Stopped, staging bills only Redis, the load
# balancer, the tunnel host if on, and storage. Its role reaches only these services, this database
# and two parameters, so neither the Discord slash command (OCT-356) nor a teammate needs AWS credentials
# beyond invoking it.

locals {
  # Each service's normal task count. The services start with it (desired_count) and the Lambda
  # restores it; Terraform ignores later changes, so an apply doesn't undo a stop.
  service_counts = merge(
    { api = 1, mcp = 1, worker = 1, "org-worker" = 1 },
    # The eKYC service (ekyc.tf), once it exists.
    var.ekyc_enabled ? { ekyc = 1 } : {},
  )
  power_function = "${var.name}-power"
}

# What staging is meant to be, "running" or "stopped". The Lambda writes it; the daily schedule
# reads it to re-stop RDS, which AWS restarts after 7 days stopped; the deploy refuses while stopped.
resource "aws_ssm_parameter" "power_state" {
  name           = "/${var.name}/power-state"
  type           = "String"
  insecure_value = "running"
  lifecycle {
    ignore_changes = [insecure_value]
  }
}

data "archive_file" "power" {
  type        = "zip"
  source_dir  = "${path.module}/power"
  excludes    = ["start.test.mjs"]
  output_path = "${path.module}/.build/power.zip"
}

resource "aws_cloudwatch_log_group" "power" {
  name              = "/aws/lambda/${local.power_function}"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "power" {
  name               = local.power_function
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "power" {
  statement {
    sid     = "Services"
    actions = ["ecs:DescribeServices", "ecs:UpdateService"]
    resources = concat(
      [aws_ecs_service.api.id, aws_ecs_service.mcp.id],
      [for service in aws_ecs_service.worker : service.id],
      aws_ecs_service.ekyc[*].id,
    )
  }

  statement {
    sid       = "Database"
    actions   = ["rds:DescribeDBInstances", "rds:StartDBInstance", "rds:StopDBInstance"]
    resources = [aws_db_instance.postgres.arn]
  }

  statement {
    sid       = "ReadDeployedTag"
    actions   = ["ssm:GetParameter"]
    resources = [aws_ssm_parameter.image_tag.arn]
  }

  statement {
    sid       = "PowerState"
    actions   = ["ssm:GetParameter", "ssm:PutParameter"]
    resources = [aws_ssm_parameter.power_state.arn]
  }

  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.power.arn}:*"]
  }
}

resource "aws_iam_role_policy" "power" {
  name   = "power"
  role   = aws_iam_role.power.id
  policy = data.aws_iam_policy_document.power.json
}

resource "aws_lambda_function" "power" {
  function_name    = local.power_function
  description      = "Start, stop and status for staging (OCT-355)"
  role             = aws_iam_role.power.arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  filename         = data.archive_file.power.output_path
  source_code_hash = data.archive_file.power.output_base64sha256
  memory_size      = 128
  # Start waits for RDS (several minutes) and /health: the Lambda maximum.
  timeout = 900

  environment {
    variables = {
      CLUSTER             = aws_ecs_cluster.core.name
      DB_INSTANCE         = aws_db_instance.postgres.identifier
      SERVICE_COUNTS      = jsonencode(local.service_counts)
      IMAGE_TAG_PARAMETER = aws_ssm_parameter.image_tag.name
      STATE_PARAMETER     = aws_ssm_parameter.power_state.name
      HEALTH_URL          = "https://${local.api_domain}/health"
    }
  }

  depends_on = [aws_iam_role_policy.power, aws_cloudwatch_log_group.power]
}

# AWS retries a failed asynchronous call twice by default. A retried `start` would set the state back to
# "running" and undo a `stop` issued in between; its error says to invoke `start` again instead. The
# daily `enforce` isn't retried either: the next day's run covers it.
resource "aws_lambda_function_event_invoke_config" "power" {
  function_name          = aws_lambda_function.power.function_name
  maximum_retry_attempts = 0
}

# --- Daily: keep a stopped staging stopped ------------------------------------------------------

data "aws_iam_policy_document" "scheduler_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "power_schedule" {
  name               = "${local.power_function}-schedule"
  assume_role_policy = data.aws_iam_policy_document.scheduler_assume.json
}

data "aws_iam_policy_document" "power_schedule" {
  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.power.arn]
  }
}

resource "aws_iam_role_policy" "power_schedule" {
  name   = "invoke-power"
  role   = aws_iam_role.power_schedule.id
  policy = data.aws_iam_policy_document.power_schedule.json
}

resource "aws_scheduler_schedule" "power_enforce" {
  name                = "${local.power_function}-enforce"
  description         = "Re-stops staging's database if AWS restarted it while staging is meant to be stopped"
  schedule_expression = "cron(0 18 * * ? *)" # 01:00 in Vietnam
  flexible_time_window {
    mode = "OFF"
  }
  target {
    arn      = aws_lambda_function.power.arn
    role_arn = aws_iam_role.power_schedule.arn
    input    = jsonencode({ action = "enforce" })
  }
}
