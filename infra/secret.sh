#!/usr/bin/env bash
# Sets one of Core's secrets in AWS Secrets Manager (octap-staging), then restarts the ECS
# services whose task definition reads it: a running task keeps the value it started with. The
# value is typed hidden, generated or read from a file, and goes to aws through a private temp file
# that is deleted right after: never in argv, shell history or on screen.
#
#   infra/secret.sh list                     every octap-staging/* secret, set or empty, and who uses it
#   infra/secret.sh set NAME                 type the value (hidden), then restart the services using it
#   infra/secret.sh set NAME --random        a fresh 32-byte base64 key instead of typing
#   infra/secret.sh set NAME --file PATH     the value is the file's content (e.g. a JSON key)
#   infra/secret.sh restart NAME             only restart the services that use NAME
#   add --no-restart to `set` to skip the restart (e.g. before the apply that adds it to a task)
#
# It refuses DATABASE_URL (Terraform writes it) and, without --force, a new value for a key that
# encrypts stored data while it has one: the old data would become unreadable (infra/README.md).
#
# Login first: aws login --profile octap-admin. Env overrides: AWS_PROFILE, AWS_REGION, PREFIX, CLUSTER.
set -euo pipefail
export MSYS_NO_PATHCONV=1 # Git Bash would rewrite paths in aws arguments
export AWS_PROFILE=${AWS_PROFILE:-octap-admin}
export AWS_REGION=${AWS_REGION:-ap-southeast-2}
PREFIX=${PREFIX:-octap-staging}
CLUSTER=${CLUSTER:-$PREFIX}

# Keys that encrypt stored data: a new value makes what they sealed unreadable. Rotate them the way
# infra/README.md says, not with a plain `set`.
DATA_KEYS=" ORGANIZATION_IDENTITY_ENCRYPTION_KEY ORGANIZATION_IDENTITY_LOOKUP_KEY OUTBOUND_EMAIL_KEY EVIDENCE_DRIVE_TOKEN_KEY "

die() { echo "$*" >&2; exit 1; }
aws_ok() { aws "$@" >/dev/null 2>&1; }

# "<service> <secret ARN>" for every secret each service's current task definition reads.
# Call it in the main shell before $(users_of ...), so it is read once per run.
SECRET_MAP=
load_map() {
  [ -n "$SECRET_MAP" ] && return
  local svc td arn
  for svc in $(aws ecs list-services --cluster "$CLUSTER" --query 'serviceArns[]' --output text | tr '\t' '\n' | sed 's#.*/##'); do
    td=$(aws ecs describe-services --cluster "$CLUSTER" --services "$svc" --query 'services[0].taskDefinition' --output text)
    for arn in $(aws ecs describe-task-definition --task-definition "$td" \
      --query 'taskDefinition.containerDefinitions[].secrets[].valueFrom' --output text | tr '\t' '\n'); do
      SECRET_MAP+="$svc $arn"$'\n'
    done
  done
  SECRET_MAP+="-"$'\n' # so an empty cluster is not read again
}

# Services that read secret NAME (an ARN ends in "-" and 6 random characters).
users_of() {
  load_map
  printf '%s' "$SECRET_MAP" | grep -E ":secret:$PREFIX/$1-[A-Za-z0-9]{6}(:|$)" | cut -d" " -f1 | sort -u || true
}

restart() {
  local name=$1 svcs
  load_map
  svcs=$(users_of "$name")
  if [ -z "$svcs" ]; then
    echo "No service reads $name yet. Add it to api_feature_secrets / worker_feature_secrets in"
    echo "terraform.tfvars (and the TF_VAR_* repository variable), then apply: infra/README.md."
    return
  fi
  for s in $svcs; do
    aws ecs update-service --cluster "$CLUSTER" --service "$s" --force-new-deployment >/dev/null
    echo "Restarting $s"
  done
  echo "Waiting for the new tasks (Ctrl+C is safe: the rollout continues)..."
  # shellcheck disable=SC2086
  aws ecs wait services-stable --cluster "$CLUSTER" --services $svcs && echo "Live on: $(echo $svcs)"
}

cmd=${1:-}; name=${2:-}
case "$cmd" in list | set | restart)
  aws_ok sts get-caller-identity || die "AWS login is not valid: run 'aws login --profile $AWS_PROFILE'. Nothing was changed." ;;
esac
case "$cmd" in
list)
  load_map
  for n in $(aws secretsmanager list-secrets --filters Key=name,Values="$PREFIX/" \
    --query 'SecretList[].Name' --output text | tr '\t' '\n' | sed "s#^$PREFIX/##" | sort); do
    if aws_ok secretsmanager get-secret-value --secret-id "$PREFIX/$n" --query VersionId; then state=set; else state=EMPTY; fi
    printf '%-40s %-6s %s\n' "$n" "$state" "$(users_of "$n" | tr '\n' ' ')"
  done
  ;;
set)
  [ -n "$name" ] || die "Usage: infra/secret.sh set NAME [--random | --file PATH] [--no-restart] [--force]"
  [ "$name" != DATABASE_URL ] || die "Terraform writes DATABASE_URL: bump db_password_version and apply (infra/README.md)."
  shift 2
  mode=prompt; file=; do_restart=1; force=0
  while [ $# -gt 0 ]; do
    case "$1" in
    --random) mode=random ;;
    --file) mode=file; file=${2:?--file needs a path}; shift ;;
    --no-restart) do_restart=0 ;;
    --force) force=1 ;;
    *) die "Unknown option: $1" ;;
    esac
    shift
  done
  aws_ok secretsmanager describe-secret --secret-id "$PREFIX/$name" ||
    die "$PREFIX/$name does not exist: Terraform creates it (secrets.tf), so apply that change first. Nothing was changed."
  if [ "$force" = 0 ] && [[ $DATA_KEYS == *" $name "* ]] &&
    aws_ok secretsmanager get-secret-value --secret-id "$PREFIX/$name" --query VersionId; then
    die "$name already has a value, and it encrypts stored data: a new one makes that data unreadable.
Rotate it as infra/README.md says, or add --force if you mean it. Nothing was changed."
  fi

  umask 077
  tmp=$(mktemp)
  trap 'rm -f "$tmp"' EXIT
  case "$mode" in
  random) openssl rand -base64 32 | tr -d '\r\n' >"$tmp" ;;
  file) [ -f "$file" ] || die "No such file: $file"; cat "$file" >"$tmp" ;;
  prompt)
    read -rsp "Value for $name (hidden): " v; echo
    v=${v%$'\r'}
    [ -n "$v" ] || die "Empty value. Nothing was changed."
    printf '%s' "$v" >"$tmp"; unset v
    ;;
  esac
  uri="file://$tmp"
  command -v cygpath >/dev/null && uri="file://$(cygpath -m "$tmp")" # aws.exe needs a Windows path

  aws secretsmanager put-secret-value --secret-id "$PREFIX/$name" --secret-string "$uri" >/dev/null
  rm -f "$tmp"
  echo "$name set."
  if [ "$do_restart" = 1 ]; then restart "$name"; fi
  ;;
restart)
  [ -n "$name" ] || die "Usage: infra/secret.sh restart NAME"
  restart "$name"
  ;;
*) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//' ;;
esac
