# Infrastructure

Terraform for Core's AWS staging environment (OCT-316), region `ap-southeast-2`.
Releasing, checking, rolling back and fixing staging: [docs/deployment.md](../docs/deployment.md).

- `bootstrap/`: the S3 bucket that holds Terraform's state. Run once per AWS account.
- `staging/`: everything else. So far: the network, the image registry, the log groups and a
  monthly budget alert (OCT-318); Postgres, Redis, the secrets, the ECS cluster and the migration
  task (OCT-319); the load balancer, `api.octap.biz` and the `api` service (OCT-320).

## First time

```sh
aws login --profile octap-admin          # an identity that can create these resources
export AWS_PROFILE=octap-admin

cd infra/bootstrap && terraform init && terraform apply
cd ../staging
cp terraform.tfvars.example terraform.tfvars   # set budget_alert_emails
terraform init && terraform plan
terraform apply                                 # after reading the plan
```

**Signed in with `aws login`?** The S3 backend does not read those credentials (`No valid credential
sources found` at `terraform init`). Export short-lived ones for the shell first:

```sh
eval "$(aws configure export-credentials --profile octap-admin --format env)"   # bash
aws configure export-credentials --profile octap-admin --format powershell | Invoke-Expression   # PowerShell
```

`bootstrap/` keeps its own state locally (git-ignored). Losing it is harmless: the bucket has
`prevent_destroy`, and `terraform import aws_s3_bucket.state octap-tfstate-<account id>` rebuilds it.

## Database, Redis and secrets (OCT-319)

Postgres (RDS) and Redis (ElastiCache) have no public address; only tasks in the `tasks` security
group reach them. Terraform creates the secrets in `terraform output secret_names`. Values other
than `DATABASE_URL` are set by hand, never in a file in this repo:

1. **An image in ECR.** On a new environment, before the first deploy (see "Deploys"), push one by
   hand, tagged with its commit SHA, and put that SHA in `terraform.tfvars` as `image_tag`. It only
   seeds the deployed tag; after that, deploys set it:

   ```sh
   REPO=$(terraform output -raw ecr_repository_url); TAG=$(git rev-parse --short HEAD)
   aws ecr get-login-password | docker login --username AWS --password-stdin "${REPO%%/*}"
   docker build -t "$REPO:$TAG" ../.. && docker push "$REPO:$TAG"
   ```

2. **`DATABASE_URL`: nothing to do.** Terraform generates the database password and writes the
   whole URL (with `sslmode=verify-full`: see "The database's certificate") into the secret. Both
   are write-only, so the password is never in state. For a new password, bump
   `db_password_version` and apply. If an apply fails halfway, bump `db_password_version` again:
   rerunning with the same number won't resend the password, and the secret could keep the old one.

3. **The other secrets** (`CONSOLE_GOOGLE_CLIENT_SECRET`, `CUSTOMER_TOKEN_SIGNING_KEY`, `ENOKI_API_KEY`, `EVIDENCE_DRIVE_TOKEN_KEY`, `MCP_OAUTH_SIGNING_KEY`, `MEMBER_PORTAL_TOKEN_SIGNING_KEY`, `OPENAI_API_KEY`,
   `ORGANIZATION_IDENTITY_ENCRYPTION_KEY`, `OTP_CODE_KEY`, `RECEIPT_LINK_KEY`, `SEPAY_API_TOKEN`, `SEPAY_WEBHOOK_SECRET`, `WALRUS_CONSOLE_API_KEY`; what each one is: `.env.example`):

   ```sh
   infra/secret.sh set <NAME>            # type the value (hidden); restarts the services that read it
   infra/secret.sh set <NAME> --random   # a key you make yourself: 32 random bytes, base64
   infra/secret.sh list                  # every secret: set or EMPTY, and which services read it
   ```

   It needs `aws login --profile octap-admin` (or `AWS_PROFILE`), and runs from Git Bash on
   Windows too. It won't overwrite a key that encrypts stored data (the CCCD keys,
   `OUTBOUND_EMAIL_KEY`, `EVIDENCE_DRIVE_TOKEN_KEY`) without `--force`: rotate those as their
   sections say. A secret no task reads yet only gets its value: add it to `api_feature_secrets` or
   `worker_feature_secrets` and apply (see "The API at api.octap.biz"). The commands in the sections
   below do the same with `aws secretsmanager put-secret-value`, without the restart.

   `REDIS_URL` is not a secret (TLS, no password): `terraform output redis_url`, used as a plain
   task setting.

4. **Migrate.** Runs `scripts/migrate.mjs` once, in a public subnet so it can pull the image:

   ```sh
   aws ecs run-task --cluster octap-staging --launch-type FARGATE \
     --task-definition octap-staging-migrate \
     --network-configuration "awsvpcConfiguration={subnets=[$(terraform output -json public_subnet_ids | jq -r '.[0]')],securityGroups=[$(terraform output -raw tasks_security_group_id)],assignPublicIp=ENABLED}"
   ```

   Its log is in CloudWatch, `/octap/staging/migrate`.

The migrations were written for Supabase. `scripts/migrate.mjs` creates Supabase's roles first on
a plain Postgres. RDS's admin user is not a superuser, but it may still create `service_role`
with `BYPASSRLS` (staging's has it). On a Postgres where the user may not, it is created without
`BYPASSRLS`. Nothing in Core runs as `service_role`.

## The API at api.octap.biz (OCT-320)

An application load balancer serves `https://api.octap.biz` (HTTP redirects to HTTPS) and forwards
to the `api` ECS service, health-checked on `/health`. The tasks accept traffic from the load
balancer only. The certificate (ACM) and the DNS records live in Cloudflare, created by
Terraform, DNS only: Cloudflare's proxy would cut a stream at 100 seconds.

1. **A Cloudflare API token** on the `octap.biz` zone with Zone Read (Terraform looks the zone up by
   name) and DNS Edit, in the shell, never in a file here:

   ```sh
   export CLOUDFLARE_API_TOKEN=...                 # bash
   $env:CLOUDFLARE_API_TOKEN = '...'               # PowerShell
   ```

2. **`terraform.tfvars`**: `console_google_client_id`, the Google OAuth client the console signs in
   with (the same one the web apps use).

3. **Feature secrets.** The API starts with only `DATABASE_URL`; each feature secret left out turns
   its feature off (503). A task can't start while a secret it names has no value, so set the
   value first (step 3 above), then add its name to `api_feature_secrets` and apply:

   ```hcl
   api_feature_secrets = ["ENOKI_API_KEY", "ORGANIZATION_IDENTITY_ENCRYPTION_KEY"]
   ```

   The dashboard assistant (OCT-308) needs `OPENAI_API_KEY` there, and its model in `openai_model`.

4. **Google sign-in.** Add `https://api.octap.biz` to the OAuth client's Authorized JavaScript
   origins (Google Cloud console). Terraform doesn't manage the client.

5. **License payments (OCT-330), optional.** Owners pay a license order by bank transfer; SePay
   reports it to `POST https://api.octap.biz/v1/billing/sepay/webhook`. In this order:
   1. In SePay (Test mode for fake money, or live), add a webhook to that URL with HMAC-SHA256
      and copy its secret. Set it as the value of `SEPAY_WEBHOOK_SECRET` (step 3 above).
   2. In `terraform.tfvars`, add `SEPAY_WEBHOOK_SECRET` to `api_feature_secrets`, and set the
      account orders are paid into, exactly as SePay lists it:

      ```hcl
      sepay_bank_account = "0123456789"
      sepay_bank_code    = "MBBank"
      ```

   3. Apply. Until all three are set, only license orders and the webhook answer 503. Moving from
      Test mode to live later is the same three values, no code change. The transfer matching runs
      in the main worker and needs nothing else.
   4. **Reconciliation, optional.** Once a day the main worker asks SePay's API for the money that
      came in, to catch a transfer whose webhook never arrived. In SePay (the same mode), create an
      API token (Company settings, API Access) and set it as the value of `SEPAY_API_TOKEN`. Then add
      it to `worker_feature_secrets`, and in Test mode point the worker at the sandbox:

      ```hcl
      worker_feature_secrets = ["SEPAY_API_TOKEN"]
      sepay_api_base_url     = "https://userapi-sandbox.sepay.vn/v2"
      ```

      Apply. Without the token only reconciliation is off; the worker logs it at start. For live,
      use a live token and leave `sepay_api_base_url` empty.

**Audit evidence on Walrus, optional (OCT-77).** The main worker seals each organization's audit
evidence on Sui either way. With a Walrus Console folder it also stores an encrypted copy of each
sealed bundle there.

1. In Walrus Console, create a **private folder first**, then mint an API key with `read_write` and
   sign its access grant: a key only reaches the private folders that exist when it is minted.
2. Set the key as the value of `WALRUS_CONSOLE_API_KEY`, without it landing in your shell history or
   on screen:

   ```sh
   read -rs KEY && aws secretsmanager put-secret-value --region ap-southeast-2      --secret-id octap-staging/WALRUS_CONSOLE_API_KEY --secret-string "$KEY"; unset KEY
   ```

3. In `terraform.tfvars`, set the folder and the Console's network, and add the secret:

   ```hcl
   worker_feature_secrets   = ["WALRUS_CONSOLE_API_KEY"] # plus SEPAY_API_TOKEN if you use it
   walrus_console_bucket_id = "<the folder's id>"
   walrus_console_network   = "mainnet"                  # or testnet; empty is mainnet
   ```

4. Apply. Without both the key and the folder, only the Walrus copy is off.

The Console's bundle also holds a service private key and account addresses: Core uses neither. Keep
them in a password manager, never in `terraform.tfvars`, a secret or a chat.

**Owners' own copies in Google Drive, optional.** An Owner can connect their Google Drive on the
Audit page; the main worker then saves each sealed period there. It uses the console's Google client.

1. In the Google Cloud project of that client: enable the Google Drive API; on the OAuth consent screen
   add the `https://www.googleapis.com/auth/drive.file` scope (only files OctaP makes); on the Web
   client add the redirect URI `https://api.<domain>/v1/evidence-drive/callback`.
2. Set `CONSOLE_GOOGLE_CLIENT_SECRET` to that client's secret, and `EVIDENCE_DRIVE_TOKEN_KEY` to 32
   random bytes in base64 (`openssl rand -base64 32`), the same way as above.
3. Add both names to `api_feature_secrets` and to `worker_feature_secrets`, and apply. Without them
   the console says saving to Google Drive is not available.
4. To let Owners choose a folder or a company's shared drive: enable the Google Picker API, create an
   API key restricted to the console's sites (`https://dash.<domain>/*`) and to the Google Picker and
   Google Drive APIs, and set it as `evidence_drive_picker_api_key` in `terraform.tfvars` (and the
   repository variable `TF_VAR_EVIDENCE_DRIVE_PICKER_API_KEY`). It is a browser key, not a secret.
   Without it Owners can only save to their My Drive.

While the consent screen is in Testing, only its test users can connect, and Google ends each
connection after 7 days: the Audit page then asks the Owner to connect again.

Check it: `curl https://api.octap.biz/health` returns 200. A deploy rolls the service out; a
version that never turns healthy is rolled back by ECS.

## The workers (OCT-321)

Two ECS services run `node api/dist/worker.js` from the same image, each with its own task role,
which is its only AWS credential (`workers.tf`, `docs/kms-signer.md`):

| Service | Jobs | KMS |
| --- | --- | --- |
| `worker` | everything but organization setup: chain submission, the indexer, webhooks, sweeps | `Sign` on the issuer key |
| `org-worker` | organization setup, budget top-ups, earn-rate changes (`WORKER_JOBS=org-setup`) | `Sign` on the program-admin key, the issuer key's public key only |

The keys (`alias/octap-testnet-issuer`, `alias/octap-testnet-program-admin`) exist outside
Terraform, which only looks them up. A deploy stops a worker's old task before it starts the new
one, so no job runs twice at once.

Both sign as the same Sui addresses as every developer's local worker, so they spend the same
testnet SUI.

Check them:

```sh
aws ecs describe-services --cluster octap-staging --services worker org-worker   --query 'services[].[serviceName,runningCount,desiredCount]'
MSYS_NO_PATHCONV=1 aws logs tail /octap/staging/worker --since 15m      # Git Bash needs MSYS_NO_PATHCONV
```

## The first System Admin

A new environment has no System Admin, so nobody can approve an organization. `scripts/console-operator.mjs --action bootstrap-admin` makes the first one: it verifies a Google ID token for `console_google_client_id` and gives that Google account the `SYSTEM_ADMIN` role, creating the user if needed. It refuses once a System Admin exists. Every later admin is made from the admin app.

It needs the database, so it runs as a one-off task of the API's task definition (which has the database, Redis and the Google client id), with the command replaced:

1. **A Google ID token.** Sign in to the business app with the account to promote, and copy the `idToken` that `POST /v1/console/auth/google` sends (DevTools → Network). It expires within an hour. Put it in your shell only, never in a file or a chat: `read -rs GOOGLE_ID_TOKEN` then paste.
2. **Run it:**

   ```sh
   aws ecs run-task --cluster octap-staging --launch-type FARGATE --task-definition octap-staging-api \
     --network-configuration "awsvpcConfiguration={subnets=[$(terraform output -json public_subnet_ids | jq -r '.[0]')],securityGroups=[$(terraform output -raw tasks_security_group_id)],assignPublicIp=ENABLED}" \
     --overrides "$(jq -n --arg token "$GOOGLE_ID_TOKEN" --arg operator "$(git config user.name)" '{containerOverrides: [{
       name: "api",
       environment: [{name: "GOOGLE_ID_TOKEN", value: $token}, {name: "OPERATOR", value: $operator}],
       command: ["sh", "-c", "printf %s \"$GOOGLE_ID_TOKEN\" | node scripts/console-operator.mjs --action bootstrap-admin --operator \"$OPERATOR\" --reason \"First System Admin\" --audit-file /tmp/operator.jsonl; s=$?; cat /tmp/operator.jsonl; exit $s"]
     }]}')"
   unset GOOGLE_ID_TOKEN
   ```

   The token passes as an environment override, so it is visible in the task's details and in CloudTrail until it expires; the tool never prints it. The result and the audit records (no token) are in `/octap/staging/api`.

## Test organizations once eKYC is on

With eKYC on (`ekyc_enabled` and `EKYC_SERVICE_KEY`), every organization that is not `VERIFIED` opens
on its verification page and the rest of its console answers 403 `VERIFICATION_REQUIRED`
(`api/src/domain/identity/README.md`, "Organizations made before eKYC"). OctaP's own test and demo
organizations don't verify with a real CCCD: right after the deploy that turns this on, mark them with
`scripts/mark-test-organizations-verified.mjs`, as a one-off task of the API's task definition (the
staging database is reachable only from inside the VPC). Without `--apply` it only lists what it would
change; read that first. It is refused on mainnet, and each organization gets an
`organization.verification.marked_for_testing` audit row with the reason. Never for a real business.

```sh
mark_test_orgs() {                       # $1: "" for the dry run, "--apply" to change them
  aws ecs run-task --cluster octap-staging --launch-type FARGATE --task-definition octap-staging-api \
    --network-configuration "awsvpcConfiguration={subnets=[$(terraform output -json public_subnet_ids | jq -r '.[0]')],securityGroups=[$(terraform output -raw tasks_security_group_id)],assignPublicIp=ENABLED}" \
    --overrides "$(jq -n --arg args "--reason \"OctaP test organizations\" $1 $ORGS" '{containerOverrides: [{
      name: "api",
      command: ["sh", "-c", ("node scripts/mark-test-organizations-verified.mjs " + $args)]
    }]}')"
}
ORGS="demo-cafe 7c9e6679-..."            # slugs or ids, agreed beforehand
mark_test_orgs ""                        # read its list in the logs, then:
mark_test_orgs --apply
```

The result is in `/octap/staging/api`.

## The database's certificate (OCT-339)

`DATABASE_URL` uses `sslmode=verify-full`: postgres.js connects over TLS and Node checks that RDS's
certificate is signed by an Amazon RDS CA and names the database's host. A host that can't show
such a certificate, such as something intercepting traffic inside the VPC, is refused.

Node only trusts its own CA list, so the image adds AWS's RDS CA bundle:
`infra/certs/rds-global-bundle.pem`, copied to `/app/certs/` and named by `NODE_EXTRA_CA_CERTS`
(`Dockerfile`). Nothing in Core's code changes, and local Postgres, which has no `sslmode` in its
URL, still connects without TLS.

**Updating the bundle.** AWS publishes it at
`https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`. It covers every region and every
CA RDS uses, including the one the instance uses today (`rds-ca-rsa2048-g1`, valid until
2027-11-28). Replace the file with a fresh download when AWS announces a new CA, or before changing
the instance's CA, then deploy before switching:

```sh
curl -fsS https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o infra/certs/rds-global-bundle.pem
aws rds describe-db-instances --db-instance-identifier octap-staging --query 'DBInstances[0].CACertificateIdentifier'
```

**Changing the URL** means bumping `db_password_version`: the URL carries the password and both are
write-only, so the secret only takes a new URL together with a new password. Running tasks keep
their old connection settings until they restart, so restart the services right after the apply
(`aws ecs update-service --force-new-deployment` for `api`, `worker` and `org-worker`; `mcp` has no database), or new
connections fail with the old password.

## The MCP server at mcp.octap.biz (OCT-307)

`octap-mcp serve-http` runs as the `mcp` service, behind the API's load balancer: requests for
`mcp.octap.biz` go to it (a host rule and its own certificate, `staging/mcp.tf`), everything else to
the API. It stores nothing and has no secrets: each request carries a console user's MCP token,
which it checks with Core, and it calls Core as that user. Anyone with a console account connects
with:

```sh
claude mcp add --transport http octap https://mcp.octap.biz/mcp
```

Sign-in happens on Core, which needs two settings:

- `MCP_OAUTH_ISSUER_URL`, `https://api.octap.biz`: set by Terraform (`staging/api.tf`).
- `MCP_OAUTH_SIGNING_KEY`, 32 random bytes in base64, a new one, never a local one. It signs MCP
  client registrations, so changing it makes every connected client register again. Generate and
  store it in one go, so it's never printed or saved anywhere else:

  ```sh
  aws secretsmanager put-secret-value --secret-id octap-staging/MCP_OAUTH_SIGNING_KEY \
    --secret-string "$(openssl rand -base64 32)"
  ```

  Then add `MCP_OAUTH_SIGNING_KEY` to `api_feature_secrets` and apply.

Answers link to the Business console (`OCTAP_CONSOLE_URL`, `https://dash.octap.biz`, set by Terraform in
`staging/mcp.tf`): a new value needs only the `mcp` service to roll.

The server reads Core's sign-in metadata when it starts and exits if Core doesn't publish it yet, so
the first time, Core goes first: apply the API with the key (`-target=aws_ecs_service.api`), then
everything.

The server refuses a request whose `Host` isn't `mcp.octap.biz` (403 `invalid_host`, a guard
against DNS rebinding). The load balancer's health checks carry the task's IP as `Host`, so their
403 is what "healthy" means here.

Check it:

```sh
curl -s https://mcp.octap.biz/.well-known/oauth-protected-resource/mcp   # points at api.octap.biz
curl -si -X POST https://mcp.octap.biz/mcp | head -5                     # 401 with WWW-Authenticate
```

## Customer sign-in (OCT-394)

Customers sign in on a page Core serves (`GET /v1/identity/sign-in`), so merchants configure no
Google client and no origin of their own. Two settings:

- `CUSTOMER_GOOGLE_CLIENT_ID`: Terraform sets it to `console_google_client_id`. Customers and
  console users sign in with one Google client, which therefore must be registered in OctaP's
  Enoki app, with `https://api.octap.biz` among its authorized JavaScript origins (MCP sign-in
  already needs that). Every customer's zkLogin address is derived from this client, so never swap
  it for another one once customers have signed in.
- `CUSTOMER_TOKEN_SIGNING_KEY`, 32 random bytes in base64. It signs the org-bound customer tokens
  merchants check with `verifyCustomer`; changing it signs every customer out.

  ```sh
  aws secretsmanager put-secret-value --secret-id octap-staging/CUSTOMER_TOKEN_SIGNING_KEY     --secret-string "$(openssl rand -base64 32)"
  ```

  Then add `CUSTOMER_TOKEN_SIGNING_KEY` to `api_feature_secrets` and apply.

Until both are set, the sign-in page and `verifyCustomer` answer 503.

## The member portal at me.octap.biz

Customers see their points, history and vouchers at `https://me.octap.biz`, and public receipts
(`/r/<serial>`, `/r/t/<token>`) live there too. The site is octap-web's `apps/member`, a static
build hosted like the consoles; this API only needs to know it:

- `MEMBER_PORTAL_ORIGINS`: Terraform sets it to `https://me.${domain}`. Core's sign-in popup sends
  a portal session only to these origins. Its API calls carry a bearer token, so CORS needs nothing
  more.
- `MEMBER_PORTAL_TOKEN_SIGNING_KEY`, 32 random bytes in base64. It signs portal sessions; changing
  it signs every member out of the portal.
- `RECEIPT_LINK_KEY`, 32 random bytes in base64. It signs the `/r/t/<token>` receipt links;
  changing it breaks every link already shared.

  Both are new secrets: this PR's `secrets.tf` change only creates them empty, so apply once
  first (merge, then apply) before setting their values, or `put-secret-value` fails with
  `ResourceNotFoundException`:

  ```sh
  aws secretsmanager put-secret-value --secret-id octap-staging/MEMBER_PORTAL_TOKEN_SIGNING_KEY --secret-string "$(openssl rand -base64 32)"
  aws secretsmanager put-secret-value --secret-id octap-staging/RECEIPT_LINK_KEY                --secret-string "$(openssl rand -base64 32)"
  ```

  Then add both to `api_feature_secrets` in `terraform.tfvars`, update the `TF_VAR_API_FEATURE_SECRETS`
  repository variable to match (`infra-plan.yml` reads it; otherwise its plan comment shows both
  being removed), and apply again.

Until the signing key is set, portal sign-in answers 503; until the receipt key is set, history lines carry no receipt link and `/r/t/<token>` pages answer 503.

## One-time codes (OCT-423)

Staging has no SMS or email provider, so one-time codes (a customer's phone number at sign-in,
OCT-280) are mock-delivered: each one is kept as a test message that System Admins read on the
internal-otp site in octap-web. They need `OTP_CODE_KEY`, 32 random bytes in base64, which hashes
the codes:

```sh
aws secretsmanager put-secret-value --secret-id octap-staging/OTP_CODE_KEY --secret-string "$(openssl rand -base64 32)"
```

Then add `OTP_CODE_KEY` to `api_feature_secrets` and apply: Terraform then also sets
`OTP_DELIVERY=mock`, or `smtp` once email is on (below). Until then, sending a code answers 503 and a
new customer can't finish signing up. Changing the key only makes the codes already sent stop
working. Core refuses mock delivery on mainnet.

## Email (Gmail SMTP)

Core sends email through a Gmail account: email codes (the budget cap raise) within the request,
and invitation emails through a queue the worker retries. Turn on 2-Step Verification on that Google
account, create an App Password (Google Account, Security, App passwords), then store it, and a key
for the queue (an invitation's link is a one-time secret, kept encrypted until sent):

```sh
aws secretsmanager put-secret-value --secret-id octap-staging/SMTP_PASSWORD --secret-string '<the 16-letter app password>'
aws secretsmanager put-secret-value --secret-id octap-staging/OUTBOUND_EMAIL_KEY --secret-string "$(openssl rand -base64 32)"
```

Set `smtp_user` in `terraform.tfvars` to the Gmail address, add `SMTP_PASSWORD` and
`OUTBOUND_EMAIL_KEY` to both `api_feature_secrets` and `worker_feature_secrets`, and apply.
Terraform sets `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_USER`, `MAIL_FROM`, and on the API
`BUSINESS_CONSOLE_URL` (the links) and `OTP_DELIVERY=smtp`: email codes are emailed, SMS codes are
still test messages, and the internal-otp site lists both (emailed ones marked as sent). A personal Gmail account sends about 500 emails a day, and its mail can land in
Spam.

## The eKYC service (ekyc/)

`ekyc.tf`: the CCCD and face checks (`ekyc/README.md`), an ECS service with no load balancer.
Core's tasks reach it at `terraform output ekyc_url` (`http://ekyc.octap-staging.internal:8080`,
a Cloud Map private name); its security group accepts that port from them only. 1 vCPU, 2 GB.
Its own image, in the `octap-ekyc` repository, released on its own with `infra/deploy-ekyc.sh`
(Core's pipeline only builds and tests it). Off until `ekyc_enabled = true`. The first time:

1. **Apply** with it still off: creates the repository, the secret, the security group and the
   private namespace.
2. **The key**, a random value Core will send as its bearer:

   ```sh
   aws secretsmanager put-secret-value --secret-id octap-staging/EKYC_SERVICE_KEY --secret-string "$(openssl rand -base64 32)"
   ```

3. **An image**, tagged with its commit (the push needs the same Docker login as Core's, see
   "Database, Redis and secrets"):

   ```sh
   REPO=$(terraform output -raw ekyc_repository_url); TAG=$(git rev-parse --short HEAD)
   docker build --platform linux/amd64 --provenance=false -t "$REPO:$TAG" ../../ekyc && docker push "$REPO:$TAG"
   ```

4. **Turn it on** with `ekyc_enabled = true` in `terraform.tfvars` and apply. The service starts
   on the seeded tag (`unset` unless you set `ekyc_image_tag` before step 1), which can't pull:
5. **Deploy the image**: `IMAGE_TAG=<TAG> AWS_REGION=ap-southeast-2 infra/deploy-ekyc.sh`. It
   writes the tag to `/octap-staging/ekyc-image-tag`, which Terraform reads from then on (it never
   overwrites it, so `ekyc_image_tag` after step 1 changes nothing).

Later releases: push a new image, then `IMAGE_TAG=<tag> AWS_REGION=ap-southeast-2 infra/deploy-ekyc.sh`.
The power switch stops and starts it with the rest of staging.

Check it: `aws ecs describe-services --cluster octap-staging --services ekyc --query 'services[0].[runningCount,desiredCount]'`
and `MSYS_NO_PATHCONV=1 aws logs tail /octap/staging/ekyc --since 15m`. It has no public address, so
test it from a task in the VPC, or locally with Docker (`ekyc/README.md`).

**Core calls it** for business onboarding (organization verification, `api/src/domain/identity/README.md`)
once the API has the same key: add `EKYC_SERVICE_KEY` to `api_feature_secrets` and apply. The API task
then gets `EKYC_URL` (`local.ekyc_url`) too. Until then verification answers 503 and new
organizations wait for a System Admin, as before. Photos kept for a review are encrypted with a key
derived from `ORGANIZATION_IDENTITY_ENCRYPTION_KEY`, which the API needs as well.

## Identity files, the CCCD key and identity alarms

`identity-files.tf`. eKYC photos kept for a review and business registration certificates go to a
private bucket (`IDENTITY_FILES_BUCKET` on the API and the worker), with SSE-KMS under its own key.
Core seals each file itself before upload, so the bucket holds only ciphertext. Core deletes a file
when its retention ends; the lifecycle rules (`evidence/` 31 days, `certificates/` 400) are the
backstop. Without the setting, files stay in Postgres as before. Moving files already in Postgres
isn't needed: they age out within 30 days of their decision.

**The CCCD key's secrets** (`ORGANIZATION_IDENTITY_ENCRYPTION_KEY`, `_LOOKUP_KEY`, `_PREVIOUS_KEYS`)
are under their own KMS key. Secrets Manager uses it for versions written after the apply, so put
the current value once more:

```sh
V=$(aws secretsmanager get-secret-value --secret-id octap-staging/ORGANIZATION_IDENTITY_ENCRYPTION_KEY --query SecretString --output text)
aws secretsmanager put-secret-value --secret-id octap-staging/ORGANIZATION_IDENTITY_ENCRYPTION_KEY --secret-string "$V"
```

**Before the first rotation**, set the lookup key to the encryption key in use, and add
`ORGANIZATION_IDENTITY_LOOKUP_KEY` to `api_feature_secrets` (same `$V`). It never changes after that.
**Rotating** (`api/src/domain/identity/README.md`): set `_PREVIOUS_KEYS` to the current key, put a new
`openssl rand -base64 32` as the encryption key, add both to `api_feature_secrets`, deploy, then run
`npm run identity:rotate-key` once as a one-off task with the API's settings (as for SQL on staging).
When it reports success, empty `_PREVIOUS_KEYS` and deploy again.

**Alerts**: Core shows identity alerts (a System Admin's unusual looks at identity files, the
retention sweep failing) as open items in the admin console, and logs them as `[identity-alert]`
(API) and `[identity-retention]` (worker). With email set up (`smtp_user`, `SMTP_PASSWORD` and
`OUTBOUND_EMAIL_KEY`), the worker also emails each new alert, and a daily reminder while files are past
their retention, to `identity_alert_emails` in `terraform.tfvars`. No AWS alarm or SNS.

## Deploys (OCT-322)

A push to `main` deploys that commit, once every check in `.github/workflows/check.yml` passes (its
`deploy` job). A push to `dev` or a PR doesn't. `main` only moves when `dev` is promoted: an
approved `dev` → `main` PR, which `.github/workflows/promote.yml` fast-forwards (its merge button
is never used). So releasing to staging is approving that PR. The job assumes `octap-staging-deploy` through
GitHub's OIDC; the role trusts only `repo:OctaPointees@325336851/octap-core@1402601476:ref:refs/heads/main` (the repository uses immutable OIDC subjects, which carry the owner and repository ids)
(`deploy_branch`), so no AWS keys are stored in GitHub. It can push to ECR, run the migrate task,
roll out the four services and write the deployed tag, nothing else (`staging/deploy.tf`).

The job builds the image, tags it with the commit's short SHA and pushes it, then runs
`infra/deploy.sh`:

1. **Migrations**, as a one-off task. If they fail, it stops and nothing else changes.
2. **`api`, `mcp`, `worker`, `org-worker`** each get a copy of their current task definition with the new
   image. ECS's circuit breaker rolls back a service whose new tasks don't turn healthy, and the job
   fails. A service that did roll out stays on the new version; the next deploy (or an `apply`)
   brings them together again.
3. **The deployed tag**, `/octap-staging/image-tag` in SSM, is written last, only if all three
   rolled out. Terraform reads its images from it, so an `apply` after a deploy keeps that image.
   An `apply` does register one more revision of each task definition and restarts the services
   once, because the revision it knows about is older than the deploy's.

Deploys run one at a time. Migrations run before the new code, so the previous version must keep
working on the new schema (add, don't rename or drop, in one step).

**Rolling back** is deploying an older commit: re-run that commit's `deploy` job in GitHub Actions.
Its image is still in ECR (the last 20 are kept), so it isn't rebuilt. Migrations aren't undone.

**Plans on PRs.** A PR that touches `infra/` gets a `terraform plan` of `staging/`
(`.github/workflows/infra-plan.yml`), with the read-only `octap-staging-plan` role. The job runs in
the GitHub environment `staging-plan` and starts only once one of its required reviewers approves
it (the PR's Checks tab, "Review deployments"); the role trusts only runs of that environment, since
a PR runs its own copy of the workflow. Before approving, check that the PR leaves
`infra-plan.yml` as it is: an approved run runs whatever that file says. Since the
repository is public, its comment lists only the resources and actions, never the plan itself. It
needs a Cloudflare token with Zone Read and DNS Read (environment secret `CLOUDFLARE_API_TOKEN_READ`)
and the `terraform.tfvars` values (environment secret `TF_VAR_BUDGET_ALERT_EMAILS`; repository variables
`TF_VAR_CONSOLE_GOOGLE_CLIENT_ID`, `TF_VAR_API_FEATURE_SECRETS`, `TF_VAR_OPENAI_MODEL`, and for license payments
`TF_VAR_SEPAY_BANK_ACCOUNT`, `TF_VAR_SEPAY_BANK_CODE`, `TF_VAR_SEPAY_API_BASE_URL`,
`TF_VAR_SEPAY_RECONCILE_INTERVAL_MS`, `TF_VAR_WORKER_FEATURE_SECRETS`, and for the database `TF_VAR_DB_PASSWORD_VERSION`,
`TF_VAR_DB_TUNNEL_ENABLED`; JSON where they're lists). Keep them equal to `terraform.tfvars`,
or the plan shows staging's values being removed. Without the first three it skips.

## The database from a laptop (OCT-357)

Teammates connecting for the first time: follow [CONNECTION_GUIDE.md](CONNECTION_GUIDE.md). This
section is for turning the tunnel host on and off.

Postgres has no public address. To open it in DBeaver or pgAdmin, turn on the tunnel host
(`staging/db-tunnel.tf`): a `t4g.micro` with no inbound port, which AWS Systems Manager forwards
through. It is free on the AWS free plan, about $10 a month after it, so turn it off when you're done.

1. **Turn it on:** set `db_tunnel_enabled = true` in `terraform.tfvars`, then plan and apply. Give
   the SSM agent a minute to register.
2. **Open the tunnel** in your own terminal, with your AWS credentials and the
   [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html).
   It stays open while the command runs:

   ```sh
   eval "$(terraform output -raw db_tunnel_command)"
   ```

3. **Connect** DBeaver or pgAdmin to `localhost:15432`, with the user, password and database from
   `DATABASE_URL`. Read it in your own terminal, never in a file or a chat:
   `aws secretsmanager get-secret-value --secret-id octap-staging/DATABASE_URL --query SecretString --output text`.
   Set SSL to `require`. To check the certificate too, use `verify-ca` with
   `infra/certs/rds-global-bundle.pem` as the root certificate (`verify-full` fails: the name is
   `localhost`, not the RDS endpoint).
4. **Turn it off:** `db_tunnel_enabled = false`, then plan and apply.

`octap_admin` owns the database, so a query here can change anything. Prefer reading; a fix to data
goes through a migration or an operator script.

## Starting and stopping staging (OCT-355)

Staging bills by the hour, so it is stopped while nobody tests. The `octap-staging-power` Lambda
(`staging/power.tf`, `staging/power/`) does it with a role that reaches only the four
services, the database and two parameters:

| Action | What it does |
| --- | --- |
| `status` | Each service's running and desired tasks, the database state, `/health`, the deployed tag, and one word: `running`, `stopped`, `starting`, `stopping` or `half up` |
| `stop` | Scales `api`, `mcp`, `worker` and `org-worker` to 0 tasks, then stops the database |
| `start` | Starts the database and waits for it, starts `api` and waits for `/health` to answer 200, then the other services, and returns once each runs its count (`service_counts` in `power.tf`). The API goes first because the MCP server reads its sign-in metadata at boot. A `stop` run meanwhile cancels it, and it stops what it had started |
| `enforce` | Daily schedule: if staging is meant to be stopped, scales the services to 0 and stops the database again |

From Discord, run `/infra status`, `/infra start` or `/infra stop` (see the next section). With your
own AWS credentials:

```sh
# status (answers in a few seconds)
aws lambda invoke --function-name octap-staging-power --cli-binary-format raw-in-base64-out \
  --payload '{"action":"status"}' /dev/stdout

# stop
aws lambda invoke --function-name octap-staging-power --cli-binary-format raw-in-base64-out \
  --payload '{"action":"stop"}' /dev/stdout

# start: takes minutes, so invoke it without waiting, then poll status
aws lambda invoke --function-name octap-staging-power --cli-binary-format raw-in-base64-out \
  --invocation-type Event --payload '{"action":"start"}' /dev/stdout
```

In PowerShell, write the payload as `'{\"action\":\"status\"}'` and the output file as `out.json`.

Stopped, staging still bills Redis, the load balancer, storage and the tunnel host if it is on.

- **What it's meant to be** is kept in `/octap-staging/power-state` (`running` or `stopped`). AWS
  starts a stopped database again after 7 days, so a daily schedule (01:00 in Vietnam, `enforce`)
  stops it again while staging is meant to be stopped.
- **`terraform apply` doesn't undo a stop:** the services ignore later changes to their task count.
  Change a normal count in `service_counts`; it takes effect at the next `start`.
- **A deploy refuses while staging is stopped** (`infra/deploy.sh`): the migrations need the
  database. Start staging, then re-run the deploy job. It also refuses when it can't read the power state; only a missing parameter counts as running.
- **The last command wins:** `start` re-reads that value at each step. A failed `start` is never
  retried by AWS, so it can't undo a later `stop`. Tests: `node --test infra/staging/power/start.test.mjs`.
- Logs: `MSYS_NO_PATHCONV=1 aws logs tail /aws/lambda/octap-staging-power --since 1h`.

## Starting and stopping staging from Discord (OCT-356)

`/infra status`, `/infra start` and `/infra stop` in the OctaP server call the power Lambda above;
`/infra delete-account` deletes a test account (below).
Anyone in the server may run `status`; `start` and `stop` need a listed user or role, and anyone else
gets a refusal only they see. The reply first shows "thinking…" under the name of whoever ran it, then
the outcome: `start` takes about 6 minutes, `stop` answers at once and the database stops a few
minutes later.

Every reply also says how much of the account's AWS credits is left and when the free plan ends,
such as "AWS credits: **$142.38** left, the free plan ends 3 Jun 2027". It comes from the Free Tier
API (`freetier:GetAccountPlanState`, in us-east-1), read alongside the power Lambda. When it can't be
read within 3 seconds, the line says so and the rest of the reply is unchanged.

The `octap-staging-discord` Lambda (`staging/discord.tf`, `staging/discord/`) is the endpoint
Discord calls, through a public function URL:

- **Every request must carry Discord's signature**, checked with the application's public key, and
  be under 5 minutes old; anything else gets 401. Commands from any other server are refused.
- **It holds no secret.** The public key is public by design, and the reply is edited through the
  command's own token (valid 15 minutes). The bot token is used once, from your terminal, to register
  the command, and never goes into Terraform, AWS or the repo.
- It answers Discord within 3 seconds, then invokes itself without waiting to run the action, and
  never retries it, so a `start` or `stop` never runs twice.
- Logs: who ran what and the outcome, never the token:
  `MSYS_NO_PATHCONV=1 aws logs tail /aws/lambda/octap-staging-discord --since 1h`.

### Setting it up

1. In the [Discord developer portal](https://discord.com/developers/applications), create an
   application, for example "OctaP Infra". Copy its **Application ID** and **Public Key** from General
   Information. Under Bot, reset and copy the **token**, and keep it in your password manager.
2. With Developer Mode on in Discord (Settings → Advanced), copy the server's id, and the user ids (or
   one role id) allowed to start and stop.
3. Set them in `terraform.tfvars` and apply. None of them is secret:

   ```hcl
   discord_application_id   = "…"
   discord_public_key       = "…"
   discord_guild_id         = "…"
   discord_allowed_user_ids = ["…", "…"]
   discord_allowed_role_id  = "" # or a role id
   ```

4. Paste the `discord_interactions_url` output into **Interactions Endpoint URL** in General
   Information and save. Discord checks it with a signed ping, so the apply must come first.
5. Add the application to the server: OAuth2 → URL Generator, scope `applications.commands`, open the
   URL and pick the OctaP server.
6. Register the command, from your terminal:

   ```sh
   DISCORD_APPLICATION_ID=… DISCORD_GUILD_ID=… DISCORD_BOT_TOKEN=… node infra/staging/discord/register.mjs
   ```

### Deleting a test account: `/infra delete-account email:<email>`

Runs `scripts/delete-account.mjs` (its header says exactly what goes and what stays) as a one-off task
of the api's task definition, the only place that reaches the database and the identity files bucket.
Anyone in the server may run it (Khánh, 2026-12-20); staging must be running.

1. The command answers with a **preview only its asker sees**: the account, each organization it alone
   owns with its rows table by table, the shared organizations it only leaves, sign-in codes and
   invitations, files, and what stays (Sui, Walrus, Google Drive copies, sent emails, logs). Nothing is
   deleted yet.
2. **Delete** deletes it, in one transaction: either everything in the preview goes or nothing does.
   Only the asker can press it, within 15 minutes, and the preview is replaced by the outcome.
   **Cancel** deletes nothing.

Guards before anything is deleted:

- **Preview, then confirm.** Nothing goes until Delete is pressed after the preview.
- **Same schema.** The script names the last migration it was checked against (`SCHEMA_MIGRATION`).
  A database at any other migration is refused, so a table the script doesn't know can't be left
  half deleted. Deploy the matching image, or update the script.
- **No System Admin.** A System Admin account is refused.
- **No end user.** An email that is also a member (end user) of any organization is refused, with
  the organizations named: the shopper side and their points stay that program's.
- **Nothing missed.** `delete-account-coverage.integration.test.ts` fails CI when a migration adds a
  link to an account or organization the script doesn't list (`COVERAGE`), or moves past
  `SCHEMA_MIGRATION`.

The Lambda logs who deleted which account and which organizations
(`discord_done`, `step: delete`). The same script runs locally:
`node --env-file=.env scripts/delete-account.mjs --email you@example.com` (preview), then `--yes`.

To let someone else start and stop staging, add their user id to `discord_allowed_user_ids` (or give
them the role) and apply. Run the command's tests with
`node --test infra/staging/discord/interaction.test.mjs`.

## Rules

- `apply` is always run by hand, after reading the plan. Deploys only change images (above).
- No secrets in these files, in `terraform.tfvars` or in outputs. Secret values go into Secrets
  Manager by hand (OCT-319); Terraform only writes generated ones, write-only.
- Commit `.terraform.lock.hcl`; never commit state, plans or `terraform.tfvars`.
