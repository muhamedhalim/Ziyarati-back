#!/usr/bin/env bash
# Take an on-demand AWS Backup recovery point of the database BEFORE migrations run, and wait (bounded)
# until it is COMPLETED. P2-08.
#
#   predeploy-recovery-point.sh <backup-vault-name> <rds-instance-arn> <backup-role-arn>
#
# Why AWS Backup and not `create-db-snapshot`: the deploy role then needs no rds:DeleteDBSnapshot (nothing
# it can delete a snapshot with) and the point lands in the same locked vault as the daily plan, so it is
# retained and protected exactly like the rest. It is deleted automatically after PREDEPLOY_RETAIN_DAYS.
#
# Exit codes:
#   0   recovery point COMPLETED
#   10  the job FAILED / ABORTED / EXPIRED / PARTIAL
#   12  timed out while still running (the job is left running; the caller must NOT migrate)
#   13  AWS answered with errors / incomplete data for too many consecutive polls, or the job did not start
#   64  usage error
#
# Environment (all optional):
#   PREDEPLOY_BACKUP_TIMEOUT_SECONDS   overall deadline                                    (default 1200)
#   PREDEPLOY_BACKUP_POLL_SECONDS      seconds between polls                               (default 15)
#   PREDEPLOY_RETAIN_DAYS              recovery point lifetime; vault lock minimum is 7    (default 14)
#   PREDEPLOY_MAX_CONSECUTIVE_ERRORS   AWS errors tolerated in a row                       (default 5)
#
# Needs backup:StartBackupJob, backup:DescribeBackupJob and iam:PassRole on the backup role. Prints job ids
# and states only.
set -uo pipefail

TIMEOUT="${PREDEPLOY_BACKUP_TIMEOUT_SECONDS:-1200}"
POLL="${PREDEPLOY_BACKUP_POLL_SECONDS:-15}"
RETAIN="${PREDEPLOY_RETAIN_DAYS:-14}"
MAX_ERRORS="${PREDEPLOY_MAX_CONSECUTIVE_ERRORS:-5}"

log()   { printf '[predeploy-backup] %s\n' "$*"; }
usage() { printf '[predeploy-backup] usage: %s <vault-name> <rds-arn> <backup-role-arn>\n' "$0" >&2; exit 64; }

[[ $# -eq 3 ]] || usage
VAULT="$1"; RDS_ARN="$2"; ROLE_ARN="$3"
for v in TIMEOUT POLL RETAIN MAX_ERRORS; do
  [[ "${!v}" =~ ^[0-9]+$ ]] || { log "invalid ${v} '${!v}' (whole number expected)"; exit 64; }
done
[[ "$TIMEOUT" -ge 1 && "$MAX_ERRORS" -ge 1 && "$RETAIN" -ge 7 ]] || { log "timeout/max-errors must be >= 1 and retention >= 7 days (vault lock minimum)"; exit 64; }
[[ "$RDS_ARN" == arn:aws:rds:*:db:* ]] || { log "not an RDS instance ARN: '${RDS_ARN}'"; exit 64; }

if ! JOB="$(aws backup start-backup-job --backup-vault-name "$VAULT" --resource-arn "$RDS_ARN" \
      --iam-role-arn "$ROLE_ARN" --lifecycle "DeleteAfterDays=${RETAIN}" \
      --query 'BackupJobId' --output text 2>&1)"; then
  log "could not start the backup job: $(head -c 300 <<<"$JOB")"
  exit 13
fi
if [[ -z "$JOB" || "$JOB" == "None" ]]; then
  log "start-backup-job returned no job id"
  exit 13
fi
log "started job ${JOB} (retention ${RETAIN} days)"

errors=0; last=""; start=$SECONDS
while :; do
  if state="$(aws backup describe-backup-job --backup-job-id "$JOB" --query 'State' --output text 2>&1)"; then
    errors=0
    if [[ "$state" != "$last" ]]; then log "job ${JOB}: ${state}"; last="$state"; fi
    case "$state" in
      COMPLETED) log "recovery point COMPLETED"; exit 0 ;;
      FAILED|ABORTED|EXPIRED|PARTIAL) log "job ended as ${state} - NOT safe to rely on"; exit 10 ;;
      CREATED|PENDING|RUNNING|ABORTING) ;;
      *) errors=$((errors + 1)); log "unexpected state '${state}' (${errors}/${MAX_ERRORS})" ;;
    esac
  else
    errors=$((errors + 1))
    log "describe-backup-job failed (${errors}/${MAX_ERRORS}): $(head -c 200 <<<"$state")"
  fi
  if [[ "$errors" -ge "$MAX_ERRORS" ]]; then
    log "no usable answer ${errors} times in a row - cannot tell whether the recovery point exists"
    exit 13
  fi
  if (( SECONDS - start >= TIMEOUT )); then
    log "TIMED OUT after ${TIMEOUT}s: job ${JOB} is still ${last:-unknown}; it was left running."
    exit 12
  fi
  sleep "$POLL"
done
