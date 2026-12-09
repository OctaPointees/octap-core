output "vpc_id" {
  value = aws_vpc.main.id
}

output "public_subnet_ids" {
  value = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  value = aws_subnet.private[*].id
}

output "ecr_repository_url" {
  value = aws_ecr_repository.core.repository_url
}

output "ecs_cluster" {
  value = aws_ecs_cluster.core.name
}

output "tasks_security_group_id" {
  value = aws_security_group.tasks.id
}

output "postgres_endpoint" {
  value = aws_db_instance.postgres.endpoint
}

output "redis_url" {
  description = "REDIS_URL for the tasks: TLS, no password (only the tasks' security group connects)."
  value       = "rediss://${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379"
}

output "api_url" {
  value = "https://${local.api_domain}"
}

output "load_balancer_dns_name" {
  value = aws_lb.public.dns_name
}

output "secret_names" {
  value = sort([for s in aws_secretsmanager_secret.core : s.name])
}

output "deploy_role_arn" {
  description = "The role a push to deploy_branch deploys with (.github/workflows/check.yml)."
  value       = aws_iam_role.deploy.arn
}

output "plan_role_arn" {
  description = "The read-only role PRs that touch infra/ plan with (.github/workflows/infra-plan.yml)."
  value       = aws_iam_role.plan.arn
}

output "deployed_image_tag" {
  value = aws_ssm_parameter.image_tag.insecure_value
}

output "db_tunnel_instance_id" {
  description = "The SSM tunnel host to Postgres, when db_tunnel_enabled (infra/README.md)."
  value       = one(aws_instance.db_tunnel[*].id)
}

output "db_tunnel_command" {
  description = "Opens localhost:15432 to Postgres. Needs the AWS Session Manager plugin."
  value = var.db_tunnel_enabled ? join(" ", [
    "aws ssm start-session --region ${var.region} --target ${aws_instance.db_tunnel[0].id}",
    "--document-name AWS-StartPortForwardingSessionToRemoteHost",
    "--parameters host=${aws_db_instance.postgres.address},portNumber=5432,localPortNumber=15432",
  ]) : null
}

output "power_function" {
  description = "Starts, stops and reports on staging (infra/README.md, OCT-355)."
  value       = aws_lambda_function.power.function_name
}

output "discord_interactions_url" {
  description = "Paste into the Discord application's Interactions Endpoint URL (OCT-356)."
  value       = local.discord_enabled ? aws_lambda_function_url.discord[0].function_url : null
}

output "exports_bucket" {
  description = "The private bucket background CSV exports are written to (OCT-402)."
  value       = aws_s3_bucket.exports.bucket
}

output "ekyc_url" {
  description = "Where Core's tasks reach the eKYC service, inside the VPC."
  value       = local.ekyc_url
}

output "ekyc_repository_url" {
  value = aws_ecr_repository.ekyc.repository_url
}
