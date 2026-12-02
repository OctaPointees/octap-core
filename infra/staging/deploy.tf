# The deploy pipeline (OCT-322): GitHub Actions deploys a push to `deploy_branch` with a role it
# assumes through OIDC, so no AWS keys are stored in GitHub. `.github/workflows/check.yml` runs
# `infra/deploy.sh` with it; `.github/workflows/infra-plan.yml` plans PRs that touch infra/ with a
# second, read-only role.

locals {
  # The start of every OIDC subject this repository's runs get. The repository uses GitHub's
  # immutable subjects (`gh api repos/OctaPointees/octap-core/actions/oidc/customization/sub`), which
  # name the owner and repository with their ids as well, so a renamed or re-created repository with
  # the same name can't assume these roles.
  github_subject_prefix = "repo:OctaPointees@325336851/octap-core@1402601476"
  github_oidc_host      = "token.actions.githubusercontent.com"
  # The GitHub environment the PR plan runs in. Its required reviewers approve each run first.
  plan_environment = "staging-plan"
  # The tag every task definition here runs: the one the last deploy wrote (below).
  image = "${aws_ecr_repository.core.repository_url}:${aws_ssm_parameter.image_tag.insecure_value}"
  # The services a deploy rolls out.
  deployed_services = concat([aws_ecs_service.api.name, aws_ecs_service.mcp.name], [for s in aws_ecs_service.worker : s.name])
}

# The image tag that's deployed. The pipeline writes it after a deploy succeeds, and Terraform reads
# it back, so an `apply` after a deploy keeps that image instead of putting an older one back.
# `image_tag` only seeds it; to deploy another commit, re-run that commit's deploy.
resource "aws_ssm_parameter" "image_tag" {
  name           = "/${var.name}/image-tag"
  description    = "The octap-core image tag deployed to staging. Written by the deploy pipeline (OCT-322)."
  type           = "String"
  insecure_value = var.image_tag
  lifecycle {
    ignore_changes = [insecure_value]
  }
}

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://${local.github_oidc_host}"
  client_id_list = ["sts.amazonaws.com"]
}

# Who may assume a role: a workflow run of this repository whose token's subject is `subject`.
data "aws_iam_policy_document" "github_assume" {
  for_each = {
    deploy = "${local.github_subject_prefix}:ref:refs/heads/${var.deploy_branch}"
    # Only a run a reviewer approved: a PR runs its own copy of the workflow, so trusting every PR
    # would let anyone with write access read the account (PR #113 review).
    plan = "${local.github_subject_prefix}:environment:${local.plan_environment}"
  }

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.github_oidc_host}:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.github_oidc_host}:sub"
      values   = [each.value]
    }
  }
}

# --- Deploy: push the image, run the migrations, roll the services out. Nothing else.

resource "aws_iam_role" "deploy" {
  name                 = "${var.name}-deploy"
  assume_role_policy   = data.aws_iam_policy_document.github_assume["deploy"].json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "deploy" {
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid = "EcrPush"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:DescribeRepositories",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = [aws_ecr_repository.core.arn]
  }

  # Task definitions have no resource-level permission for these.
  statement {
    sid       = "TaskDefinitions"
    actions   = ["ecs:DescribeTaskDefinition", "ecs:RegisterTaskDefinition"]
    resources = ["*"]
  }

  # A registered revision carries the provider's default tags.
  statement {
    sid       = "TagTaskDefinitions"
    actions   = ["ecs:TagResource"]
    resources = ["arn:aws:ecs:${var.region}:${data.aws_caller_identity.current.account_id}:task-definition/${var.name}-*"]
    condition {
      test     = "StringEquals"
      variable = "ecs:CreateAction"
      values   = ["RegisterTaskDefinition"]
    }
  }

  statement {
    sid       = "RunMigrations"
    actions   = ["ecs:RunTask"]
    resources = ["arn:aws:ecs:${var.region}:${data.aws_caller_identity.current.account_id}:task-definition/${aws_ecs_task_definition.migrate.family}:*"]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.core.arn]
    }
  }

  statement {
    sid       = "WatchMigrations"
    actions   = ["ecs:DescribeTasks"]
    resources = ["arn:aws:ecs:${var.region}:${data.aws_caller_identity.current.account_id}:task/${aws_ecs_cluster.core.name}/*"]
  }

  statement {
    sid       = "MigrationLogs"
    actions   = ["logs:GetLogEvents"]
    resources = ["${aws_cloudwatch_log_group.process["migrate"].arn}:*"]
  }

  statement {
    sid       = "RollOut"
    actions   = ["ecs:DescribeServices", "ecs:UpdateService"]
    resources = [for s in local.deployed_services : "arn:aws:ecs:${var.region}:${data.aws_caller_identity.current.account_id}:service/${aws_ecs_cluster.core.name}/${s}"]
  }

  # A new revision keeps the roles the old one had; only to ECS.
  statement {
    sid       = "PassTaskRoles"
    actions   = ["iam:PassRole"]
    resources = concat([aws_iam_role.task_execution.arn, aws_iam_role.api.arn], [for r in aws_iam_role.worker : r.arn])
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  statement {
    sid       = "DeployedTag"
    actions   = ["ssm:GetParameter", "ssm:PutParameter"]
    resources = [aws_ssm_parameter.image_tag.arn]
  }

  # A deploy refuses while staging is stopped (infra/deploy.sh, OCT-355).
  statement {
    sid       = "PowerState"
    actions   = ["ssm:GetParameter"]
    resources = [aws_ssm_parameter.power_state.arn]
  }
}

resource "aws_iam_role_policy" "deploy" {
  name   = "deploy"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy.json
}

# --- Plan: read-only, for `terraform plan` on PRs, once a reviewer approved the run (environment
# `staging-plan`). It can't change anything, read a secret's value or take the state lock (the plan
# runs with -lock=false).

resource "aws_iam_role" "plan" {
  name                 = "${var.name}-plan"
  assume_role_policy   = data.aws_iam_policy_document.github_assume["plan"].json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "plan_read_only" {
  role       = aws_iam_role.plan.name
  policy_arn = "arn:aws:iam::aws:policy/ReadOnlyAccess"
}

# ReadOnlyAccess reads no secret's value already; this keeps it that way if AWS widens it. The plan
# only needs the secrets' metadata, and the state holds no value (write-only attributes, data.tf).
data "aws_iam_policy_document" "plan_deny" {
  statement {
    sid       = "NoSecretValues"
    effect    = "Deny"
    actions   = ["secretsmanager:GetSecretValue", "kms:Decrypt"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "plan_deny" {
  name   = "no-secret-values"
  role   = aws_iam_role.plan.id
  policy = data.aws_iam_policy_document.plan_deny.json
}

data "aws_caller_identity" "current" {}
