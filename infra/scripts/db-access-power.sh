#!/usr/bin/env bash
# P3-4 / COST-02: start and stop the database-access bastion (`zt-<env>-dbaccess`) so it only runs while someone needs
# it. A stopped t4g.nano costs only its volume. Nothing is deleted; the instance, its role and the secret stay.
#
#   db-access-power.sh status|start|stop [environment]      (default environment: production)
#
#   start   starts the instance and waits until SSM reports it Online (about a minute), then prints the tunnel hint.
#   stop    refuses while a Session Manager session is Active on it (a live tunnel); otherwise stops it.
#   status  prints the instance id and state.
#
# Needs: aws cli v2 and ec2:DescribeInstances/StartInstances/StopInstances, ssm:DescribeSessions,
# ssm:DescribeInstanceInformation (the operator role has them; see runbooks/db-access.md).
set -uo pipefail

ACTION="${1:?status|start|stop}"
ENVIRONMENT="${2:-production}"
NAME="zt-${ENVIRONMENT}-dbaccess"
WAIT_SECONDS="${DB_ACCESS_WAIT_SECONDS:-180}"

log() { printf '[db-access %s] %s\n' "$ENVIRONMENT" "$*"; }

ID="$(aws ec2 describe-instances --filters "Name=tag:Name,Values=${NAME}" "Name=instance-state-name,Values=pending,running,stopping,stopped" \
  --query 'Reservations[].Instances[].InstanceId' --output text 2>/dev/null | awk '{print $1}')"
if [[ -z "$ID" || "$ID" == "None" ]]; then
  log "no instance named ${NAME} (is enable_db_access on for this environment?)"
  exit 1
fi
STATE="$(aws ec2 describe-instances --instance-ids "$ID" --query 'Reservations[0].Instances[0].State.Name' --output text)"

case "$ACTION" in
  status)
    log "${ID} is ${STATE}"
    ;;
  start)
    if [[ "$STATE" == "running" ]]; then log "${ID} already running"; else
      aws ec2 start-instances --instance-ids "$ID" >/dev/null || { log "start failed"; exit 1; }
      log "starting ${ID}"
    fi
    deadline=$(( $(date +%s) + WAIT_SECONDS ))
    while :; do
      PING="$(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=${ID}" --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null)"
      [[ "$PING" == "Online" ]] && break
      if (( $(date +%s) >= deadline )); then log "not Online in SSM after ${WAIT_SECONDS}s (last: ${PING:-none})"; exit 1; fi
      sleep "${DB_ACCESS_POLL_SECONDS:-5}"
    done
    log "ready. Tunnel: see infra/runbooks/db-access.md (target ${ID}). Stop it when finished: db-access-power.sh stop"
    ;;
  stop)
    if [[ "$STATE" == "stopped" ]]; then log "${ID} already stopped"; exit 0; fi
    ACTIVE="$(aws ssm describe-sessions --state Active --filters "key=Target,value=${ID}" --query 'length(Sessions)' --output text 2>/dev/null)"
    if [[ "$ACTIVE" != "0" ]]; then
      log "REFUSING to stop: ${ACTIVE:-unknown} active session(s) on ${ID}. Close the tunnel first."
      exit 2
    fi
    aws ec2 stop-instances --instance-ids "$ID" >/dev/null || { log "stop failed"; exit 1; }
    log "stopping ${ID}"
    ;;
  *)
    echo "usage: db-access-power.sh status|start|stop [environment]" >&2
    exit 64
    ;;
esac
