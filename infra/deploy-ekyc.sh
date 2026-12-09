#!/usr/bin/env bash
# Deploys one octap-ekyc image to staging's `ekyc` service: registers a copy of its task definition
# with the new image, rolls it out, waits until it's done (ECS's circuit breaker rolls back a version
# that never turns healthy, and this fails), then writes the tag to /<name>/ekyc-image-tag so a later
# `terraform apply` keeps it.
#
# Push the image first (infra/README.md, "The eKYC service"). Not part of Core's pipeline yet.
#
# Usage: IMAGE_TAG=<tag> infra/deploy-ekyc.sh   (needs aws and jq; AWS_REGION set)
set -euo pipefail

: "${IMAGE_TAG:?IMAGE_TAG is the octap-ekyc image tag to deploy}"
NAME=${NAME:-octap-staging}
CLUSTER=${CLUSTER:-$NAME}
SERVICE=ekyc
ROLLOUT_TIMEOUT_SECONDS=${ROLLOUT_TIMEOUT_SECONDS:-900}
REPOSITORY_URL=$(aws ecr describe-repositories --repository-names octap-ekyc \
  --query 'repositories[0].repositoryUri' --output text)
IMAGE="$REPOSITORY_URL:$IMAGE_TAG"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

aws ecr describe-images --repository-name octap-ekyc --image-ids "imageTag=$IMAGE_TAG" >/dev/null

power=$(aws ssm get-parameter --name "/$NAME/power-state" --query Parameter.Value --output text 2>/dev/null || echo running)
if [ "$power" = "stopped" ]; then
  log "staging is stopped: nothing was deployed. Start it, then re-run this."
  exit 1
fi

current=$(aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" \
  --query 'services[0].taskDefinition' --output text)
aws ecs describe-task-definition --task-definition "$current" --include TAGS --output json >"$work/current.json"
jq --arg image "$IMAGE" '
  .tags as $tags
  | .taskDefinition
  | .containerDefinitions |= map(.image = $image)
  | {family, taskRoleArn, executionRoleArn, networkMode, containerDefinitions, volumes,
     placementConstraints, requiresCompatibilities, cpu, memory, runtimePlatform,
     tags: (if ($tags | length) > 0 then $tags else null end)}
  | with_entries(select(.value != null))' "$work/current.json" >"$work/next.json"
next=$(aws ecs register-task-definition --cli-input-json "file://$work/next.json" \
  --query 'taskDefinition.taskDefinitionArn' --output text)
aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --task-definition "$next" \
  --query 'service.serviceName' --output text >/dev/null
log "$SERVICE: rolling out ${next##*/}"

deadline=$((SECONDS + ROLLOUT_TIMEOUT_SECONDS))
while :; do
  state=$(aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" --output json |
    jq -r --arg td "$next" '[.services[0].deployments[] | select(.taskDefinition == $td) | .rolloutState][0] // "GONE"')
  case "$state" in
    COMPLETED) break ;;
    FAILED | GONE)
      log "$SERVICE: rolled back to its previous version ($state). Logs: /octap/staging/ekyc"
      exit 1
      ;;
  esac
  if [ "$SECONDS" -ge "$deadline" ]; then
    log "$SERVICE: still rolling out after ${ROLLOUT_TIMEOUT_SECONDS}s"
    exit 1
  fi
  sleep 15
done

aws ssm put-parameter --name "/$NAME/ekyc-image-tag" --value "$IMAGE_TAG" --overwrite >/dev/null
log "$SERVICE: done, $IMAGE_TAG deployed"
