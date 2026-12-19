#!/usr/bin/env bash
# Deploy one image tag to one environment (infra/docs/DEPLOYMENT.md §1–2).
#
#   ecs-deploy.sh <staging|production> <image-tag> <api-base-url>
#
# 1. For each family (migrate, api, worker): take the LATEST ACTIVE revision —
#    i.e. whatever Terraform last registered — replace ONLY the image, register.
# 2. Run the migrate task once and require exit code 0 (schema first; every
#    migration must be backward-compatible with the previous image).
# 3. Point both services at their new revisions; wait (wait-ecs-rollout.sh, bounded) until THOSE
#    revisions are PRIMARY + COMPLETED (the ECS deployment circuit breaker rolls back automatically
#    on failure and the wait reports it).
# 4. verify-deployed-image.sh: both services run exactly this tag (single COMPLETED
#    deployment, all tasks up, ECR digest == the digest CI pushed).
# 5. Smoke-test liveness + readiness through the public ALB.
#    If step 4 or 5 fails, both services are put back on the revisions that were running before
#    (rollback_services; ROLLBACK_ON_FAILURE=off disables it). So does a rollout that step 3 could not
#    confirm (timeout or AWS errors); a rollout ECS itself failed or rolled back is left to ECS.
#
# Needs: aws cli v2, jq, curl. Credentials: the zt-<env>-github-deploy role.
set -euo pipefail

ENV="${1:?environment (staging|production)}"
TAG="${2:?image tag}"
API_URL="${3:?api base url, e.g. https://api.ziyaratech.com}"

CLUSTER="zt-${ENV}"
REGION="${AWS_REGION:?AWS_REGION must be set}"
ECR_REPOSITORY="${ECR_REPOSITORY:-ziyaratech/backend}" # staging (shared account) uses ziyaratech-staging/backend
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
IMAGE="${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${ECR_REPOSITORY}:${TAG}"

log() { printf '[deploy %s] %s\n' "$ENV" "$*"; }

# Confirm the image exists before touching anything, and pin everything below to its DIGEST.
IMAGE_DIGEST="$(aws ecr describe-images --repository-name "$ECR_REPOSITORY" --image-ids imageTag="$TAG"   --query 'imageDetails[0].imageDigest' --output text)"
if ! [[ "$IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  log "image tag ${TAG} not found in ECR (got '${IMAGE_DIGEST}')"
  exit 1
fi
if [[ -n "${EXPECTED_IMAGE_DIGEST:-}" && "$IMAGE_DIGEST" != "$EXPECTED_IMAGE_DIGEST" ]]; then
  log "ECR tag ${TAG} is ${IMAGE_DIGEST} but this run pushed ${EXPECTED_IMAGE_DIGEST} - refusing to deploy"
  exit 1
fi
log "image ${IMAGE} (${IMAGE_DIGEST})"

# -- Image vulnerability gate ------------------------------------------------
# ECR scans on push, asynchronously. ecr-scan-gate.sh polls the scan of THIS digest with a
# bounded deadline, distinguishes IN_PROGRESS / COMPLETE / FAILED / UNSUPPORTED / API errors, and
# only evaluates CRITICAL findings once the scan is COMPLETE. IMAGE_SCAN_GATE:
#   enforce (default) - CRITICAL findings, or a scan that cannot be evaluated, block the deploy
#   warn              - the same conditions are reported but do not block
#   skip              - set by the workflow when an existing image_tag is redeployed (rollback)
bash "$(dirname "$0")/ecr-scan-gate.sh" "$IMAGE_DIGEST" "${IMAGE_SCAN_GATE:-enforce}"

# P2-8 / SEC-05: HIGH findings, against the reviewed allow-list (ecr-high-allowlist.txt). IMAGE_HIGH_GATE is
# off | warn | enforce; the workflow starts it at "warn". Skipped for a rollback, like the CRITICAL gate.
if [[ "${IMAGE_SCAN_GATE:-enforce}" != "skip" ]]; then
  bash "$(dirname "$0")/ecr-high-gate.sh" "$IMAGE_DIGEST" "${IMAGE_HIGH_GATE:-off}"
fi

register_with_image() {
  local family="$1"
  aws ecs describe-task-definition --task-definition "$family" --include TAGS --output json \
    | jq --arg IMAGE "$IMAGE" '
        .tags as $tags
        | .taskDefinition
        | .containerDefinitions |= map(.image = $IMAGE)
        | del(.taskDefinitionArn, .revision, .status, .requiresAttributes,
              .compatibilities, .registeredAt, .registeredBy, .deregisteredAt)
        | if ($tags | length) > 0 then .tags = $tags else . end' \
    > "/tmp/${family}.json"
  aws ecs register-task-definition --cli-input-json "file:///tmp/${family}.json" \
    --query 'taskDefinition.taskDefinitionArn' --output text
}

# ── Pre-migration recovery point (P2-08) ────────────────────────────────────
# PREDEPLOY_RECOVERY_POINT=on takes an on-demand AWS Backup recovery point of the database BEFORE the
# migrate task runs and waits (bounded) for it. If it does not complete the deploy STOPS here, before any
# schema change. It needs the deploy role's backup permissions (Terraform: predeploy_backup_vault_arn /
# predeploy_backup_role_arn) and three repository variables.
# Readiness finalization (2026-12-15): production must DECIDE. "unset" (no repository variable) refuses the
# deploy before anything changes; "off" is a deliberate, visible opt-out (warning + run summary). Other
# environments treat unset as off.
predeploy_gate() { # <env> <value>  -> prints take|skip, or exits 1 (refuse)
  local env="$1" value="${2:-unset}"
  case "$value" in
    on) echo take ;;
    off)
      if [[ "$env" == production ]]; then
        echo "::warning::production deploy WITHOUT a pre-migration recovery point (PREDEPLOY_RECOVERY_POINT=off). Rollback of a bad migration then relies on point-in-time recovery only." >&2
        [[ -n "${GITHUB_STEP_SUMMARY:-}" ]] && echo "- WARNING: no pre-migration recovery point (PREDEPLOY_RECOVERY_POINT=off)" >> "$GITHUB_STEP_SUMMARY"
      fi
      echo skip ;;
    unset|"")
      if [[ "$env" == production ]]; then
        echo "::error::PREDEPLOY_RECOVERY_POINT is not set for production. Set the repository variables PREDEPLOY_RECOVERY_POINT=on, PREDEPLOY_BACKUP_VAULT, PREDEPLOY_BACKUP_RDS_ARN and PREDEPLOY_BACKUP_ROLE_ARN (infra/runbooks/staging-rehearsals-023.md, P0-9), or set PREDEPLOY_RECOVERY_POINT=off to deploy without one on purpose. Nothing was changed." >&2
        return 1
      fi
      echo skip ;;
    *) echo "::error::PREDEPLOY_RECOVERY_POINT must be on or off, got '$value'. Nothing was changed." >&2; return 1 ;;
  esac
}
PREDEPLOY_MODE="$(predeploy_gate "$ENV" "${PREDEPLOY_RECOVERY_POINT:-unset}")" || exit 1
if [[ "$PREDEPLOY_MODE" == "take" ]]; then
  : "${PREDEPLOY_BACKUP_VAULT:?PREDEPLOY_BACKUP_VAULT (e.g. zt-production-primary)}"
  : "${PREDEPLOY_BACKUP_RDS_ARN:?PREDEPLOY_BACKUP_RDS_ARN}"
  : "${PREDEPLOY_BACKUP_ROLE_ARN:?PREDEPLOY_BACKUP_ROLE_ARN}"
  log "taking a pre-migration recovery point (AWS Backup)"
  if ! bash "$(dirname "$0")/predeploy-recovery-point.sh" "$PREDEPLOY_BACKUP_VAULT" "$PREDEPLOY_BACKUP_RDS_ARN" "$PREDEPLOY_BACKUP_ROLE_ARN"; then
    log "PRE-DEPLOY RECOVERY POINT FAILED - stopping before the migration; nothing was changed."
    exit 1
  fi
fi

# New task-definition revisions are registered only after the recovery-point gate, so a refused deploy changes nothing.
MIGRATE_TD="$(register_with_image "${CLUSTER}-migrate")"
API_TD="$(register_with_image "${CLUSTER}-api")"
WORKER_TD="$(register_with_image "${CLUSTER}-worker")"
log "registered: ${MIGRATE_TD##*/} ${API_TD##*/} ${WORKER_TD##*/}"

# ── Migrations (one-off task in the worker's private network) ───────────────
NETWORK="$(aws ecs describe-services --cluster "$CLUSTER" --services "${CLUSTER}-worker" \
  --query 'services[0].networkConfiguration' --output json)"

TASK_ARN="$(aws ecs run-task --cluster "$CLUSTER" --task-definition "$MIGRATE_TD" \
  --launch-type FARGATE --network-configuration "$NETWORK" --started-by "ci-migrate-${TAG:0:20}" \
  --query 'tasks[0].taskArn' --output text)"
log "migrate task ${TASK_ARN##*/} started"

# Bounded wait (P3-03): MIGRATE_TIMEOUT_SECONDS, default 30 min. The AWS waiter this replaced gave up after
# ~10 min and aborted the deploy while the migration was still running. A timeout is a FAILED deploy (the
# old version keeps serving) but the task is never stopped by us - killing a migration part-way can leave
# half-applied DDL. Re-run the deploy once it has finished: migrations are idempotent and lock-protected.
MIGRATE_RC=0
bash "$(dirname "$0")/wait-ecs-task.sh" "$CLUSTER" "$TASK_ARN" || MIGRATE_RC=$?
if [[ "$MIGRATE_RC" == "12" ]]; then
  log "MIGRATION STILL RUNNING after ${MIGRATE_TIMEOUT_SECONDS:-1800}s - the deploy stops here; services were NOT rolled and the task was NOT stopped."
  log "watch: aws logs tail /ziyaratech/${ENV}/migrate --since 30m --follow ; when it has finished, re-run this deploy"
  exit 1
elif [[ "$MIGRATE_RC" != "0" ]]; then
  EXIT_CODE="$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK_ARN" \
    --query 'tasks[0].containers[0].exitCode' --output text 2>/dev/null || echo unknown)"
  REASON="$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK_ARN" \
    --query 'tasks[0].[stoppedReason, containers[0].reason]' --output text 2>/dev/null || echo unknown)"
  log "MIGRATION FAILED (wait exit ${MIGRATE_RC}, container exit ${EXIT_CODE}): ${REASON}"
  log "logs: aws logs tail /ziyaratech/${ENV}/migrate --since 30m"
  exit 1
fi
log "migrations applied"

# P1-8 / CICD-01: remember what is running NOW, so a failure AFTER the rollout (digest check, smoke test)
# can put it back. The ECS circuit breaker only covers tasks that never become healthy; a revision that
# starts fine but fails readiness would otherwise stay live. Disable with ROLLBACK_ON_FAILURE=off.
PREV_API_TD="$(aws ecs describe-services --cluster "$CLUSTER" --services "${CLUSTER}-api" \
  --query 'services[0].taskDefinition' --output text 2>/dev/null || true)"
PREV_WORKER_TD="$(aws ecs describe-services --cluster "$CLUSTER" --services "${CLUSTER}-worker" \
  --query 'services[0].taskDefinition' --output text 2>/dev/null || true)"

# Re-point both services at the revisions captured above and wait (bounded) until they are PRIMARY +
# COMPLETED. Migrations are NOT undone: every migration must stay backward-compatible with the previous image.
rollback_services() {
  local why="$1"
  if [[ "${ROLLBACK_ON_FAILURE:-on}" != "on" ]]; then
    log "${why} - ROLLBACK_ON_FAILURE is off; the new revision stays live."
    return 1
  fi
  if ! [[ "$PREV_API_TD" == arn:* && "$PREV_WORKER_TD" == arn:* ]]; then
    log "${why} - no previous revision was captured; cannot roll back automatically."
    return 1
  fi
  if [[ "$PREV_API_TD" == "$API_TD" && "$PREV_WORKER_TD" == "$WORKER_TD" ]]; then
    log "${why} - the previous revisions are the ones that just failed; nothing to roll back to."
    return 1
  fi
  log "${why} - ROLLING BACK to ${PREV_API_TD##*/} / ${PREV_WORKER_TD##*/}"
  aws ecs update-service --cluster "$CLUSTER" --service "${CLUSTER}-api" \
    --task-definition "$PREV_API_TD" --query 'service.serviceName' --output text >/dev/null
  aws ecs update-service --cluster "$CLUSTER" --service "${CLUSTER}-worker" \
    --task-definition "$PREV_WORKER_TD" --query 'service.serviceName' --output text >/dev/null
  if bash "$(dirname "$0")/wait-ecs-rollout.sh" "$CLUSTER" "${CLUSTER}-api=${PREV_API_TD}" "${CLUSTER}-worker=${PREV_WORKER_TD}"; then
    log "ROLLBACK COMPLETE: back on ${PREV_API_TD##*/} / ${PREV_WORKER_TD##*/}. This deploy still FAILED."
  else
    log "ROLLBACK DID NOT COMPLETE - act now: aws ecs describe-services --cluster ${CLUSTER} --services ${CLUSTER}-api ${CLUSTER}-worker"
  fi
  return 0
}

# on_rollout_failure <wait-ecs-rollout.sh exit code>   (specs/024 F09)
#   10 FAILED / rolled back by the circuit breaker -> ECS already restores the old revision; no second rollback
#   11 superseded by another deployment            -> someone else owns the service now; never touch it
#   12 timeout, 13 AWS errors                       -> nothing proves the new revision works, and ECS may still
#      finish rolling it out after this job has failed, without the verify or smoke checks: put the previous
#      revisions back (rollback_services, so ROLLBACK_ON_FAILURE=off still disables it).
on_rollout_failure() {
  local rc="$1"
  case "$rc" in
    12 | 13) rollback_services "ROLLOUT NOT CONFIRMED (wait exit ${rc})" || true ;;
    10) log "ECS reported the new deployment FAILED or rolled it back (exit 10); its circuit breaker restores the previous revision - no second rollback." ;;
    11) log "another deployment replaced this one (exit 11); the services are left as they are." ;;
    *) log "rollout wait ended with exit ${rc}; no automatic rollback - check: aws ecs describe-services --cluster ${CLUSTER} --services ${CLUSTER}-api ${CLUSTER}-worker" ;;
  esac
}

# deep_smoke_probe NAME PATH EXPECTED_STATUS [JQ_FILTER]
# 0 when ${API_URL}PATH answers EXPECTED_STATUS (and, when given, the JSON body satisfies the jq filter).
# Three attempts, so a task that is still warming a cache does not roll back a good release.
deep_smoke_probe() {
  local name="$1" path="$2" want="$3" filter="${4:-}" attempt code body_file
  body_file="$(mktemp)"
  for attempt in 1 2 3; do
    code="$(curl -sS -o "$body_file" -w '%{http_code}' --max-time 15 "${API_URL}${path}" 2>/dev/null || true)"
    code="${code:-000}"
    if [[ "$code" == "$want" ]]; then
      if [[ -z "$filter" ]] || jq -e "$filter" "$body_file" >/dev/null 2>&1; then
        rm -f "$body_file"
        return 0
      fi
      log "smoke ${name}: HTTP ${code} but the body did not satisfy the check (attempt ${attempt}/3)"
    else
      log "smoke ${name}: expected HTTP ${want}, got ${code} (attempt ${attempt}/3)"
    fi
    [[ "$attempt" -lt 3 ]] && sleep "${DEEP_SMOKE_RETRY_DELAY:-3}"
  done
  rm -f "$body_file"
  return 1
}

# ── Roll services ───────────────────────────────────────────────────────────
aws ecs update-service --cluster "$CLUSTER" --service "${CLUSTER}-api" \
  --task-definition "$API_TD" --query 'service.serviceName' --output text >/dev/null
aws ecs update-service --cluster "$CLUSTER" --service "${CLUSTER}-worker" \
  --task-definition "$WORKER_TD" --query 'service.serviceName' --output text >/dev/null
log "waiting for the rollout of ${API_TD##*/} / ${WORKER_TD##*/} (circuit breaker rolls back on failure)"
# NOT `aws ecs wait services-stable`: that waiter ignores rolloutState and the task definition, so it
# can return while the new deployment is still IN_PROGRESS or after a rollback. wait-ecs-rollout.sh
# polls (bounded by ROLLOUT_TIMEOUT_SECONDS) until THESE task definitions are PRIMARY + COMPLETED and
# exits 10/11/12/13 for failed-or-rolled-back / superseded / timeout / AWS errors.
ROLLOUT_RC=0
bash "$(dirname "$0")/wait-ecs-rollout.sh" "$CLUSTER" "${CLUSTER}-api=${API_TD}" "${CLUSTER}-worker=${WORKER_TD}" || ROLLOUT_RC=$?
if [[ "$ROLLOUT_RC" != "0" ]]; then
  log "ROLLOUT NOT COMPLETE (wait exit ${ROLLOUT_RC}) - see the [rollout] lines above (events, deployment states)."
  on_rollout_failure "$ROLLOUT_RC"
  exit 1
fi

# Independent re-check (cheap, one read each): the revision that won must be the one we registered.
RUNNING_TD="$(aws ecs describe-services --cluster "$CLUSTER" --services "${CLUSTER}-api" \
  --query 'services[0].taskDefinition' --output text)"
if [[ "$RUNNING_TD" != "$API_TD" ]]; then
  log "DEPLOYMENT ROLLED BACK: api is running ${RUNNING_TD##*/}, expected ${API_TD##*/}"
  exit 1
fi

# Same check for the worker: its circuit breaker also rolls back silently, and a
# worker stuck on the old revision means new job code is not running.
RUNNING_WTD="$(aws ecs describe-services --cluster "$CLUSTER" --services "${CLUSTER}-worker" \
  --query 'services[0].taskDefinition' --output text)"
if [[ "$RUNNING_WTD" != "$WORKER_TD" ]]; then
  log "DEPLOYMENT ROLLED BACK: worker is running ${RUNNING_WTD##*/}, expected ${WORKER_TD##*/}"
  exit 1
fi

# ── Prove ECS runs the image this run shipped (tag, completed rollout, digest) ──
# EXPECTED_IMAGE_DIGEST is exported by the workflow after the push; empty on a rollback.
if ! bash "$(dirname "$0")/verify-deployed-image.sh" "$ENV" "$TAG" "${EXPECTED_IMAGE_DIGEST:-}"; then
  rollback_services "IMAGE VERIFICATION FAILED" || true
  exit 1
fi

# ── Smoke test through the public entry point ───────────────────────────────
if ! curl -fsS --retry 5 --retry-delay 5 "${API_URL}/api/v1/health" >/dev/null; then
  rollback_services "SMOKE TEST FAILED (liveness unreachable)" || true
  exit 1
fi
READY="$(curl -fsS --retry 5 --retry-delay 5 "${API_URL}/api/v1/system/health/readiness" || true)"
STATUS="$(jq -r '.status // .data.status // empty' <<<"$READY" 2>/dev/null || true)"
if [[ "$STATUS" != "ok" && "$STATUS" != "busy" ]]; then
  log "readiness not ok: ${READY:-<no response>}"
  rollback_services "SMOKE TEST FAILED (readiness)" || true
  exit 1
fi

# ── Deeper smoke (GAP-36 / task 3.6) ────────────────────────────────────────
# Liveness and readiness prove the process is up and can reach its dependencies; they do not prove it can
# still SERVE. These three anonymous calls go through the same ALB/WAF path a clinic or patient uses and
# touch the pieces a bad release breaks first: the global guard chain, the database read path, and the
# error path. Any failure rolls the deploy back exactly like a failed readiness check.
#   DEEP_SMOKE=off skips them (emergency switch only; the skip is logged as a warning).
if [[ "${DEEP_SMOKE:-on}" == "off" ]]; then
  log "WARNING: deep smoke checks skipped (DEEP_SMOKE=off)"
else
  if ! deep_smoke_probe "public plans (database read)" "/api/v1/public/plans" 200 '(.plans // .data.plans) | type == "array"'; then
    rollback_services "SMOKE TEST FAILED (public plans)" || true
    exit 1
  fi
  if ! deep_smoke_probe "public discovery cities (marketplace read path)" "/api/v1/public/discovery/cities" 200 '.'; then
    rollback_services "SMOKE TEST FAILED (public discovery)" || true
    exit 1
  fi
  # No cookie, so the auth guard must answer 401. A 5xx here means the guard chain itself is broken, and a
  # 200 would mean an authenticated route has become public.
  if ! deep_smoke_probe "auth guard rejects an anonymous caller" "/api/v1/auth/me" 401; then
    rollback_services "SMOKE TEST FAILED (auth guard)" || true
    exit 1
  fi
fi
log "deployed ${TAG} — readiness ${STATUS}"

# ── Record the last known-good SHA (P4-04c; opt-in) ─────────────────────────
# LAST_GOOD_SHA_PARAM=/ziyaratech/production/last-good-sha writes the tag that just passed verification and
# the smoke test, so a rollback (or a rebuild) always has a recorded target. Failure to record is a warning:
# the deploy itself already succeeded.
if [[ -n "${LAST_GOOD_SHA_PARAM:-}" ]]; then
  if aws ssm put-parameter --name "$LAST_GOOD_SHA_PARAM" --type String --overwrite --value "$TAG" >/dev/null 2>&1; then
    log "recorded last-good tag ${TAG} in ${LAST_GOOD_SHA_PARAM}"
  else
    log "WARNING: could not record the last-good tag in ${LAST_GOOD_SHA_PARAM} (deploy itself succeeded)"
  fi
fi
