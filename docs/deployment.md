# Deploying Core (staging)

For a teammate who has to release, check, fix or roll back staging without asking. Commands to copy,
not explanations: how each piece is built is in [infra/README.md](../infra/README.md).

## What runs where

```
Internet ──HTTPS──► load balancer (ACM certificate; DNS in Cloudflare, not proxied)
                     ├─ api.octap.biz ──► ECS Fargate: api
                     └─ mcp.octap.biz ──► ECS Fargate: mcp
                                         ECS Fargate: worker      (issuer KMS key)
                                         ECS Fargate: org-worker  (program-admin KMS key)
                                         one-off task: migrate    (every deploy)
                     RDS Postgres 17 · ElastiCache Redis 7 (private, no public address)
                     ECR · Secrets Manager · SSM · CloudWatch Logs · Terraform state in S3
```

- AWS account `967307910342`, region `ap-southeast-2` (Sydney), ECS cluster `octap-staging`.
- Sui testnet. One task per service (`service_counts` in `infra/staging/power.tf`).
- Budget alert at $120 a month (`monthly_budget_usd`), mailed to `budget_alert_emails`.

## Access you need

```sh
aws login --profile octap-admin
export AWS_PROFILE=octap-admin AWS_REGION=ap-southeast-2
export MSYS_NO_PATHCONV=1      # Git Bash only: stops it rewriting /octap/... into a Windows path
```

- Reading logs and status needs only that. Releasing needs a GitHub reviewer, not AWS (below).
- Terraform reads `aws login` credentials only once exported for the shell:
  `eval "$(aws configure export-credentials --profile octap-admin --format env)"`.
- On Windows, use the 64-bit Terraform (`terraform version` says `windows_amd64`): one provider has
  no 32-bit build, so `terraform init` fails on `windows_386`.

## Release (how a deploy happens)

1. Merge PRs into `dev` as usual. Nothing deploys.
2. Open a PR from `dev` into `main` titled `chore(release): dev into main`, listing the commits.
3. Someone with write access **who didn't open it** approves it. `.github/workflows/promote.yml`
   then fast-forwards `main` to `dev`. **Never press the merge button**: a squash or rebase gives
   `main` commits `dev` doesn't have.
4. The push to `main` runs `check.yml`. Its `deploy` job builds and pushes the image (tagged with the
   short commit SHA), runs the migrations, rolls out `api`, `mcp`, `worker` and `org-worker`, and
   writes the tag to `/octap-staging/image-tag`. It takes about 10 minutes.
5. Check:

   ```sh
   curl -s https://api.octap.biz/health          # {"status":"ok",...}
   aws ssm get-parameter --name /octap-staging/image-tag --query Parameter.Value --output text
   git rev-parse --short=7 origin/main           # the same tag
   ```

The deploy refuses while staging is stopped: start it (below), then re-run the job.

## Is it healthy?

```sh
curl -s https://api.octap.biz/health
aws ecs describe-services --cluster octap-staging --services api mcp worker org-worker \
  --query 'services[].[serviceName,runningCount,desiredCount,deployments[0].rolloutState]' --output table
aws lambda invoke --function-name octap-staging-power --cli-binary-format raw-in-base64-out \
  --payload '{"action":"status"}' /dev/stdout
```

`/health` statuses:

| Status | Meaning |
| --- | --- |
| `ok` (200) | Database, Redis and the Sui RPC answer |
| `degraded` (200) | Only the Sui RPC is down: reads and accepted commands still work; chain work queues up |
| `down` (503) | Database or Redis unreachable: the load balancer takes the task out |

## Read logs

One log group per process, kept 30 days: `/octap/staging/api`, `worker`, `org-worker`, `mcp`,
`migrate`.

```sh
aws logs tail /octap/staging/api --follow --since 15m
aws logs tail /octap/staging/worker --since 1h --filter-pattern ERROR
aws logs tail /octap/staging/migrate --since 1h          # why a deploy stopped at the migrations
aws logs tail /aws/lambda/octap-staging-power --since 1h # start / stop
```

A task that crashed on start says why in its stopped reason:

```sh
aws ecs list-tasks --cluster octap-staging --service-name api --desired-status STOPPED --query 'taskArns[0]' --output text \
  | xargs -I{} aws ecs describe-tasks --cluster octap-staging --tasks {} \
      --query 'tasks[0].[stoppedReason,containers[0].reason,containers[0].exitCode]'
```

## Roll back

Deploy an older commit: in GitHub Actions, open that commit's `Checks` run on `main` and re-run its
`deploy` job. The image is still in ECR (the last 20 are kept), so nothing is rebuilt.

**A rollback doesn't undo migrations.** Migrations run before the new code, and every migration only
adds (no rename or drop in the same release), so the older code still runs on the newer schema. If a
release broke that rule, fix forward with a new migration instead of rolling back.

## Migrations

- They run automatically at the start of each deploy. If one fails, the deploy stops and the
  previous version keeps serving: read `/octap/staging/migrate`.
- Run them by hand (from `infra/staging`, after `terraform init`):

  ```sh
  aws ecs run-task --cluster octap-staging --launch-type FARGATE --task-definition octap-staging-migrate \
    --network-configuration "awsvpcConfiguration={subnets=[$(terraform output -json public_subnet_ids | jq -r '.[0]')],securityGroups=[$(terraform output -raw tasks_security_group_id)],assignPublicIp=ENABLED}"
  ```

## Secrets and settings

- Secret values live in Secrets Manager under `octap-staging/<NAME>`, set by hand, never in the repo,
  `terraform.tfvars`, GitHub or a chat. Terraform creates the empty secret and passes its name to a
  service; it never sees the value. What each secret is: `.env.example`.
- List them and whether each has a value (prints no values):

  ```sh
  for id in $(aws secretsmanager list-secrets --filters Key=name,Values=octap-staging/ --query 'SecretList[].Name' --output text); do
    echo "$id versions=$(aws secretsmanager list-secret-version-ids --secret-id "$id" --query 'length(Versions)' --output text)"
  done
  ```

- Set or change one, typing the value so it isn't in your shell history:

  ```sh
  read -rs -p "value: " V && aws secretsmanager put-secret-value --secret-id octap-staging/<NAME> --secret-string "$V"; unset V
  ```

  PowerShell: `$s = Read-Host value -AsSecureString`, then pass
  `[Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))`.

- **Turning on a feature secret**, in this order, because a task can't start while a secret it names
  is empty: set the value, then add its name to `api_feature_secrets` (or `worker_feature_secrets`)
  in `terraform.tfvars` and in the matching repository variable, then plan and apply.
- **After changing a value** that's already passed, restart the service: secrets are read at start.

  ```sh
  aws ecs update-service --cluster octap-staging --service api --force-new-deployment --query 'service.serviceName'
  ```

- **Rotating** signs people out: `MCP_OAUTH_SIGNING_KEY` (every MCP client registers again),
  `CUSTOMER_TOKEN_SIGNING_KEY` (every customer signs in again). `DATABASE_URL`: bump
  `db_password_version` and apply, then restart `api`, `worker` and `org-worker`.

## Change the infrastructure

```sh
cd infra/staging
eval "$(aws configure export-credentials --profile octap-admin --format env)"
export CLOUDFLARE_API_TOKEN=...     # Zone Read + DNS Edit on octap.biz, in the shell only
terraform init
terraform plan -out=tf.plan         # read it: nothing destroyed or replaced that you didn't mean
terraform apply tf.plan
```

- `apply` is always by hand, from the latest `dev`. Applying an older branch removes what was
  applied from newer code (for example the start/stop Lambda).
- `terraform.tfvars` isn't in git: get the current copy from whoever applied last, and compare it
  with the repository variables (`gh variable list`). A missing line turns a feature off or, for
  `db_password_version` and `db_tunnel_enabled`, changes the database password or removes the
  tunnel.
- Task-definition lines for `hostPort` and `mountPoints` in a plan are AWS filling in defaults, not
  changes.
- A PR that touches `infra/` gets a plan comment once a `staging-plan` reviewer approves its run
  (the PR's Checks tab, "Review deployments"). Check first that the PR doesn't change
  `infra-plan.yml`: an approved run runs the PR's copy of it.

## Database

- `db.t4g.micro`, single AZ, deletion protection on, automated backups kept 1 day, a final snapshot
  if it's ever deleted.
- Restore to a point in time (into a new instance; switching `DATABASE_URL` to it is a Terraform
  change):

  ```sh
  aws rds restore-db-instance-to-point-in-time --source-db-instance-identifier octap-staging \
    --target-db-instance-identifier octap-staging-restore --use-latest-restorable-time
  ```

- Connect from a laptop through the SSM tunnel: [infra/CONNECTION_GUIDE.md](../infra/CONNECTION_GUIDE.md).

## Start and stop

Stopped, staging bills only Redis, the load balancer, storage, and the tunnel host if it's on.

```sh
aws lambda invoke --function-name octap-staging-power --cli-binary-format raw-in-base64-out \
  --payload '{"action":"stop"}' /dev/stdout
aws lambda invoke --function-name octap-staging-power --cli-binary-format raw-in-base64-out \
  --invocation-type Event --payload '{"action":"start"}' /dev/stdout   # minutes: poll status
```

## Common problems

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `deploy` fails at `configure-aws-credentials`: "Not authorized to perform sts:AssumeRoleWithWebIdentity" | The deploy role's trusted subject doesn't match the token's. The repository uses immutable OIDC subjects (`repo:OctaPointees@325336851/octap-core@1402601476:…`) | `github_subject_prefix` in `infra/staging/deploy.tf` must match `gh api repos/OctaPointees/octap-core/actions/oidc/customization/sub` |
| `deploy` stops: staging is stopped | The power state is `stopped` | Start staging, re-run the job |
| `deploy` fails at the migrations | A migration errored | `/octap/staging/migrate`; fix forward in a new PR. The old version keeps serving |
| `deploy` fails at a rollout | The new tasks never turned healthy; ECS rolled that service back | The service's stopped reason and log (above). Usually a missing setting or an empty secret it names |
| 502 or 503 from api.octap.biz | No healthy `api` task | `describe-services`, then the stopped reason and `/octap/staging/api` |
| A feature answers 503 | Its feature secret isn't set or isn't passed | "Secrets and settings" |
| Earns stay `PENDING` | `worker` down, or the issuer address out of testnet SUI | `/octap/staging/worker`; top up the address |
| An assistant answer is cut off | The load balancer's idle timeout (300 s) | Keep answers shorter; a stream that sends nothing for 300 s is closed |
| MCP answers 403 `invalid_host` | A request whose `Host` isn't `mcp.octap.biz` | Expected for the load balancer's health checks; otherwise check the client's URL |
| CI plan "skipped" or fails to sign in | A `staging-plan` secret or repository variable is missing, or the plan role's subject is wrong | `infra/README.md`, "Plans on PRs", and the OIDC row above |
