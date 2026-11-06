#!/usr/bin/env bash
# Wait (bounded) for ONE one-off ECS task - the deploy's migrate task - to stop, and say how it ended.
#
#   wait-ecs-task.sh <cluster> <task-arn>
#
# Why this exists (P3-03 / W11): the deploy used `aws ecs wait tasks-stopped`, whose waiter gives up after
# about 10 minutes (100 polls x 6 s) and fails the command - so a migration that legitimately needs longer
# aborted the DEPLOY while the task was still running, and the next attempt could collide with it. This
# polls for as long as MIGRATE_TIMEOUT_SECONDS (default 30 minutes), distinguishes "failed" from "still
# running", and NEVER stops the task: killing a migration part-way can leave half-applied DDL.
#
# Exit codes (each is a different operator action):
#   0   the task STOPPED and its container exited 0
#   10  the task STOPPED with a non-zero exit code, or the container never produced one
#   12  timed out while the task was still running (it was NOT stopped)
#   13  AWS answered with errors / incomplete data for too many consecutive polls
#   64  usage error
#
# Environment (all optional):
#   MIGRATE_TIMEOUT_SECONDS          overall deadline                                   (default 1800)
#   MIGRATE_POLL_SECONDS             seconds between polls                              (default 10)
#   MIGRATE_MAX_CONSECUTIVE_ERRORS   AWS errors / incomplete answers tolerated in a row (default 5)
#
# Needs only ecs:DescribeTasks. Prints ECS-generated fields only (status, exit code, stop reason).
set -uo pipefail

TIMEOUT="${MIGRATE_TIMEOUT_SECONDS:-1800}"
POLL="${MIGRATE_POLL_SECONDS:-10}"
MAX_ERRORS="${MIGRATE_MAX_CONSECUTIVE_ERRORS:-5}"

log()   { printf '[migrate-wait] %s\n' "$*"; }
usage() { printf '[migrate-wait] usage: %s <cluster> <task-arn>\n' "$0" >&2; exit 64; }

[[ $# -eq 2 ]] || usage
CLUSTER="$1"; TASK="$2"
for v in TIMEOUT POLL MAX_ERRORS; do
  [[ "${!v}" =~ ^[0-9]+$ ]] || { log "invalid ${v} '${!v}' (whole seconds/count expected)"; exit 64; }
done
[[ "$TIMEOUT" -ge 1 && "$MAX_ERRORS" -ge 1 ]] || { log "timeout and max errors must be >= 1"; exit 64; }

errors=0
last_status=""
start=$SECONDS
while :; do
  if out="$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" \
        --query 'tasks[0].[lastStatus, containers[0].exitCode, stoppedReason]' --output text 2>&1)"; then
    status="$(awk -F'\t' '{print $1}' <<<"$out")"
    code="$(awk -F'\t' '{print $2}' <<<"$out")"
    reason="$(awk -F'\t' '{print $3}' <<<"$out")"
    if [[ -z "$status" || "$status" == "None" ]]; then
      errors=$((errors + 1))
      log "describe-tasks returned no task (${errors}/${MAX_ERRORS})"
    else
      errors=0
      if [[ "$status" != "$last_status" ]]; then
        log "task ${TASK##*/}: ${status}"
        last_status="$status"
      fi
      if [[ "$status" == "STOPPED" ]]; then
        if [[ "$code" == "0" ]]; then log "container exited 0"; exit 0; fi
        log "task stopped; container exit code '${code}', reason: ${reason}"
        exit 10
      fi
    fi
  else
    errors=$((errors + 1))
    log "describe-tasks failed (${errors}/${MAX_ERRORS}): $(head -c 200 <<<"$out")"
  fi

  if [[ "$errors" -ge "$MAX_ERRORS" ]]; then
    log "AWS gave no usable answer ${errors} times in a row - cannot tell whether the migration finished"
    exit 13
  fi
  if (( SECONDS - start >= TIMEOUT )); then
    log "TIMED OUT after ${TIMEOUT}s: the migrate task is still ${last_status:-unknown}. It was NOT stopped."
    exit 12
  fi
  sleep "$POLL"
done
