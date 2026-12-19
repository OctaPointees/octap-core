# The Discord slash command (OCT-356): `/infra status`, `start` and `stop` from the team's server, through the
# power Lambda (power.tf), and `/infra delete-account`, which runs scripts/delete-account.mjs as a
# one-off task of the api's task definition (the database and the identity files bucket are only
# reachable from there). Discord calls this Lambda's public function URL; every request must carry
# Discord's signature, checked against the application's public key. It holds no secret: the reply is
# edited through each interaction's own token, and the bot token stays in the terminal that runs
# discord/register.mjs. Created only once `discord_application_id` is set.

locals {
  discord_enabled  = var.discord_application_id != ""
  discord_function = "${var.name}-discord"
  # Built from the name, not the resource, so the role can name its own function.
  discord_function_arn = "arn:aws:lambda:${var.region}:${data.aws_caller_identity.current.account_id}:function:${local.discord_function}"
}

data "archive_file" "discord" {
  count       = local.discord_enabled ? 1 : 0
  type        = "zip"
  source_dir  = "${path.module}/discord"
  excludes    = ["register.mjs", "interaction.test.mjs"]
  output_path = "${path.module}/.build/discord.zip"
}

resource "aws_cloudwatch_log_group" "discord" {
  count             = local.discord_enabled ? 1 : 0
  name              = "/aws/lambda/${local.discord_function}"
  retention_in_days = var.log_retention_days
}

resource "aws_iam_role" "discord" {
  count              = local.discord_enabled ? 1 : 0
  name               = local.discord_function
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "discord" {
  count = local.discord_enabled ? 1 : 0

  statement {
    sid       = "Power"
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.power.arn]
  }

  # Its own asynchronous second half, which does the work after Discord's 3 seconds.
  statement {
    sid       = "Itself"
    actions   = ["lambda:InvokeFunction"]
    resources = [local.discord_function_arn]
  }

  # `/infra delete-account`: a one-off task of the api's task definition, in this cluster only.
  statement {
    sid       = "RunDeleteAccountTask"
    actions   = ["ecs:RunTask"]
    resources = ["arn:aws:ecs:${var.region}:${data.aws_caller_identity.current.account_id}:task-definition/${aws_ecs_task_definition.api.family}:*"]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.core.arn]
    }
  }

  statement {
    sid       = "WatchDeleteAccountTask"
    actions   = ["ecs:DescribeTasks"]
    resources = ["arn:aws:ecs:${var.region}:${data.aws_caller_identity.current.account_id}:task/${aws_ecs_cluster.core.name}/*"]
  }

  # Running the task hands it the api's two roles; nothing else.
  statement {
    sid       = "PassApiTaskRoles"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.task_execution.arn, aws_iam_role.api.arn]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  # The script's one JSON line, from the task's own log stream.
  statement {
    sid       = "ReadDeleteAccountOutput"
    actions   = ["logs:GetLogEvents"]
    resources = ["${aws_cloudwatch_log_group.process["api"].arn}:log-stream:api/api/*"]
  }

  # The AWS credits left, shown in every reply. The Free Tier API has no resource-level permissions.
  statement {
    sid       = "Credits"
    actions   = ["freetier:GetAccountPlanState"]
    resources = ["*"]
  }

  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.discord[0].arn}:*"]
  }
}

resource "aws_iam_role_policy" "discord" {
  count  = local.discord_enabled ? 1 : 0
  name   = "discord"
  role   = aws_iam_role.discord[0].id
  policy = data.aws_iam_policy_document.discord[0].json
}

resource "aws_lambda_function" "discord" {
  count            = local.discord_enabled ? 1 : 0
  function_name    = local.discord_function
  description      = "Discord /infra status, start, stop and delete-account for staging (OCT-356)"
  role             = aws_iam_role.discord[0].arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  filename         = data.archive_file.discord[0].output_path
  source_code_hash = data.archive_file.discord[0].output_base64sha256
  memory_size      = 128
  # The second half waits for the power Lambda's start (several minutes). Discord's interaction
  # token, which edits the reply, lasts 15 minutes.
  timeout = 900

  environment {
    variables = {
      POWER_FUNCTION           = aws_lambda_function.power.function_name
      DISCORD_APPLICATION_ID   = var.discord_application_id
      DISCORD_PUBLIC_KEY       = var.discord_public_key
      DISCORD_GUILD_ID         = var.discord_guild_id
      DISCORD_ALLOWED_USER_IDS = join(",", var.discord_allowed_user_ids)
      DISCORD_ALLOWED_ROLE_ID  = var.discord_allowed_role_id
      # /infra delete-account's task: the api's task definition (its latest revision), network and logs.
      ECS_CLUSTER         = aws_ecs_cluster.core.name
      API_TASK_FAMILY     = aws_ecs_task_definition.api.family
      TASK_SUBNETS        = join(",", aws_subnet.public[*].id)
      TASK_SECURITY_GROUP = aws_security_group.tasks.id
      TASK_LOG_GROUP      = aws_cloudwatch_log_group.process["api"].name
    }
  }

  depends_on = [aws_iam_role_policy.discord, aws_cloudwatch_log_group.discord]
}

# Its own retry of the second half would run `start` or `stop` twice; one failure is reported in
# the reply instead.
resource "aws_lambda_function_event_invoke_config" "discord" {
  count                  = local.discord_enabled ? 1 : 0
  function_name          = aws_lambda_function.discord[0].function_name
  maximum_retry_attempts = 0
}

# Public, as Discord must reach it; the signature check is the authentication.
resource "aws_lambda_function_url" "discord" {
  count              = local.discord_enabled ? 1 : 0
  function_name      = aws_lambda_function.discord[0].function_name
  authorization_type = "NONE"
}

resource "aws_lambda_permission" "discord_url" {
  count                  = local.discord_enabled ? 1 : 0
  statement_id           = "DiscordFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.discord[0].function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

# A public function URL needs this as well as lambda:InvokeFunctionUrl, or AWS answers 403. Limited to
# calls that come through the URL.
resource "aws_lambda_permission" "discord_url_invoke" {
  count                    = local.discord_enabled ? 1 : 0
  statement_id             = "DiscordFunctionUrlInvoke"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.discord[0].function_name
  principal                = "*"
  invoked_via_function_url = true
}
