#!/usr/bin/env bash
# Deploys one image to staging (OCT-322). The pipeline runs it after pushing the image
# (.github/workflows/check.yml), with the deploy role (infra/staging/deploy.tf):
#
#   1. Runs the migrations as a one-off task. If they fail, it stops: nothing else changed.
#   2. Gives api, mcp, worker and org-worker a copy of their current task definition with the new image,
#      and waits for each rollout. ECS's circuit breaker rolls a service that doesn't turn healthy
#      back to its last version, and this fails.
#   3. Writes the tag to the deployed-tag parameter, so a later `terraform apply` keeps it.
#
# It refuses while staging is stopped (`/<name>/power-state`, OCT-355).
#
# Usage: IMAGE_TAG=<tag> infra/deploy.sh   (needs aws and jq; AWS_REGION set)
set -euo pipefail

: "${IMAGE_TAG:?IMAGE_TAG is the image tag to deploy}"
NAME=${NAME:-octap-staging}
CLUSTER=${CLUSTER:-$NAME}
SERVICES=${SERVICES:-api mcp worker org-worker}
ROLLOUT_TIMEOUT_SECONDS=${ROLLOUT_TIMEOUT_SECONDS:-1200}
REPOSITORY_URL=$(aws ecr describe-repositories --repository-names octap-core \
  --query 'repositories[0].repositoryUri' --output text)
IMAGE="$REPOSITORY_URL:$IMAGE_TAG"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

# Registers a copy of a task definition (an ARN or a family) with every container on $IMAGE, and
# prints the new revision's ARN.
register_with_image() {
  aws ecs describe-task-definition --task-definition "$1" --include TAGS --output json >"$work/current.json"
  jq --arg image "$IMAGE" '
    .tags as $tags
    | .taskDefinition
    | .containerDefinitions |= map(.image = $image)
    | {family, taskRoleArn, executionRoleArn, networkMode, containerDefinitions, volumes,
       placementConstraints, requiresCompatibilities, cpu, memory, runtimePlatform,
       tags: (if ($tags | length) > 0 then $tags else null end)}
    | with_entries(select(.value != null))' "$work/current.json" >"$work/next.json"
  aws ecs register-task-definition --cli-input-json "file://$work/next.json" \
    --query 'taskDefinition.taskDefinitionArn' --output text
}

# --- 0. Staging must be running (OCT-355)

# Stopped, the database is down: migrations can't run and the services have no tasks to roll. Refuse,
# and deploy again (re-run this job) after starting staging.
# Only a missing parameter (power.tf not applied yet) means running. Any other error stops the deploy,
# so a denied or failed read never passes for running.
if ! power=$(aws ssm get-parameter --name "/$NAME/power-state" --query Parameter.Value --output text 2>"$work/power.err"); then
  if grep -q ParameterNotFound "$work/power.err"; then
    power=running
  else
    log "could not read /$NAME/power-state, so nothing was deployed: $(cat "$work/power.err")"
    exit 1
  fi
fi
if [ "$power" = "stopped" ]; then
  log "staging is stopped: nothing was deployed. Start it (infra/README.md), then re-run this deploy."
  exit 1
fi

# --- 1. Migrations

# The migrate task runs where the api does: same subnets, same security group.
network=$(aws ecs describe-services --cluster "$CLUSTER" --services api \
  --query 'services[0].networkConfiguration' --output json)
migrate=$(register_with_image "$NAME-migrate")
log "migrations: $migrate"
task=$(aws ecs run-task --cluster "$CLUSTER" --launch-type FARGATE --task-definition "$migrate" \
  --network-configuration "$network" --started-by "deploy-$IMAGE_TAG" \
  --query 'tasks[0].taskArn' --output text)
aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$task"
aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" --output json >"$work/task.json"
exit_code=$(jq -r '.tasks[0].containers[0].exitCode // "none"' "$work/task.json")
aws logs get-log-events --log-group-name "/octap/staging/migrate" \
  --log-stream-name "migrate/migrate/${task##*/}" --start-from-head \
  --query 'events[].message' --output text 2>/dev/null | tr '\t' '\n' || true
if [ "$exit_code" != "0" ]; then
  log "migrations failed (exit code $exit_code, $(jq -r '.tasks[0].stoppedReason' "$work/task.json")). Nothing was deployed."
  exit 1
fi
log "migrations applied"

# --- 2. Roll out

declare -A deployed
for service in $SERVICES; do
  current=$(aws ecs describe-services --cluster "$CLUSTER" --services "$service" \
    --query 'services[0].taskDefinition' --output text)
  deployed[$service]=$(register_with_image "$current")
  aws ecs update-service --cluster "$CLUSTER" --service "$service" \
    --task-definition "${deployed[$service]}" --query 'service.serviceName' --output text >/dev/null
  log "$service: rolling out ${deployed[$service]##*/}"
done

# Waits until each service's deployment of its new revision has COMPLETED. A FAILED one was rolled
# back by the circuit breaker.
deadline=$((SECONDS + ROLLOUT_TIMEOUT_SECONDS))
pending="$SERVICES"
failed=""
while [ -n "$pending" ]; do
  still=""
  for service in $pending; do
    state=$(aws ecs describe-services --cluster "$CLUSTER" --services "$service" --output json |
      jq -r --arg td "${deployed[$service]}" \
        '[.services[0].deployments[] | select(.taskDefinition == $td) | .rolloutState][0] // "GONE"')
    case "$state" in
      COMPLETED) log "$service: done" ;;
      FAILED | GONE)
        log "$service: rolled back to its previous version ($state)"
        failed="$failed $service"
        ;;
      *) still="$still $service" ;;
    esac
  done
  pending=${still# }
  if [ -n "$pending" ]; then
    if [ "$SECONDS" -ge "$deadline" ]; then
      log "still rolling out after ${ROLLOUT_TIMEOUT_SECONDS}s:$still"
      exit 1
    fi
    sleep 15
  fi
done

if [ -n "$failed" ]; then
  log "deploy failed:$failed. The deployed tag stays $(aws ssm get-parameter --name "/$NAME/image-tag" --query Parameter.Value --output text)."
  exit 1
fi

# --- 3. Record it

aws ssm put-parameter --name "/$NAME/image-tag" --value "$IMAGE_TAG" --overwrite >/dev/null
log "deployed $IMAGE_TAG"
