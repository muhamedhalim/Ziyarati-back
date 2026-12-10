#!/usr/bin/env bash
# On-demand STAGING power switch (infra/docs/STAGING-ON-DEMAND.md). Staging ONLY: it refuses any other
# account, region, Terraform directory or state bucket, and never reads or writes production resources.
#
#   staging-power.sh status
#   staging-power.sh start   [--dry-run]   RDS up -> Terraform recreates NAT/ALB/WAF/Valkey/ECS -> DNS -> verify
#   staging-power.sh stop    [--dry-run]   Valkey snapshot -> Terraform destroys ONLY the ephemeral set -> RDS stopped
#   staging-power.sh guard                 auto-stop after STAGING_MAX_HOURS (default 8); re-stop an RDS AWS restarted
#   staging-power.sh dns-sync [--dry-run]  upsert the DNS records Terraform reports (ACM validation, SES, api) in Route 53
#
# Stop NEVER deletes: the database, S3 uploads, KMS keys, secrets, ECR, the VPC, the ACM certificate, state.
# The ephemeral set is selected from `terraform state list` by pattern and the destroy plan is machine-checked
# against an allow-list of resource types before anything is applied.
#
# Needs: aws cli v2, terraform >= 1.10, jq, curl. Credentials: an identity allowed to manage the staging stack.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
TF_DIR="${STAGING_TF_DIR:-$HERE/../terraform/environments/staging}"
EXPECTED_ACCOUNT="270370109141"
EXPECTED_REGION="eu-central-1"
CLUSTER="zt-staging"
DB_ID="zt-staging-pg"
VALKEY_ID="zt-staging-valkey"
VALKEY_SNAPSHOT="zt-staging-valkey-last"
STATE_PARAM="/ziyaratech/staging/power-state"
MAX_HOURS="${STAGING_MAX_HOURS:-8}"
DRY=0

log() { printf '[staging %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
die() { log "REFUSED: $*" >&2; exit 1; } # stderr, so a die inside $(...) is still shown
tf() { terraform -chdir="$TF_DIR" "$@"; }
mut() { if ((DRY)); then log "DRY-RUN would run: $*"; else "$@"; fi; }

# Resource types a STOP may delete. Anything else in the destroy plan aborts the run.
ALLOWED_DESTROY='["aws_ecs_service","aws_appautoscaling_target","aws_appautoscaling_policy","aws_lb","aws_lb_listener","aws_lb_listener_rule","aws_wafv2_web_acl","aws_wafv2_web_acl_association","aws_wafv2_web_acl_logging_configuration","aws_cloudwatch_log_group","aws_cloudwatch_log_resource_policy","aws_cloudwatch_log_data_protection_policy","aws_cloudwatch_metric_alarm","aws_cloudwatch_dashboard","aws_elasticache_replication_group","aws_nat_gateway","aws_eip","aws_route","aws_secretsmanager_secret_version"]'

# Terraform addresses (from `state list`) that make up the ephemeral set.
EPHEMERAL_RE='^module\.platform\.module\.ecs\.aws_ecs_service\.|^module\.platform\.module\.ecs\.aws_appautoscaling_|^module\.platform\.module\.waf\.|^module\.platform\.module\.alb\.aws_lb\.this$|^module\.platform\.module\.alb\.aws_lb_listener\.|^module\.platform\.module\.elasticache\.aws_elasticache_replication_group\.this$|^module\.platform\.module\.network\.aws_nat_gateway\.|^module\.platform\.module\.network\.aws_eip\.nat|^module\.platform\.module\.network\.aws_route\.app_default'

# --- guards ---------------------------------------------------------------------------------------
assert_staging() {
  local acct region
  acct="$(aws sts get-caller-identity --query Account --output text)" || die "no AWS credentials"
  [[ "$acct" == "$EXPECTED_ACCOUNT" ]] || die "account ${acct} is not ${EXPECTED_ACCOUNT}"
  # environments/staging/terraform.tfvars does not commit account_id; feed Terraform the identity just verified.
  export TF_VAR_account_id="$acct"
  region="${AWS_REGION:-${AWS_DEFAULT_REGION:-}}"
  [[ "$region" == "$EXPECTED_REGION" ]] || die "AWS_REGION must be ${EXPECTED_REGION} (got '${region}')"
  [[ -f "$TF_DIR/main.tf" && "$(basename "$TF_DIR")" == "staging" ]] || die "Terraform directory is not environments/staging"
  [[ -f "$TF_DIR/backend.hcl" ]] || die "backend.hcl missing (copy backend.hcl.example)"
  grep -Eq '^bucket[[:space:]]*=[[:space:]]*"zt-staging-tfstate-' "$TF_DIR/backend.hcl" || die "backend.hcl bucket is not a zt-staging-tfstate bucket"
  grep -Eq '^environment[[:space:]]*=' "$TF_DIR/terraform.tfvars" && die "terraform.tfvars must not override environment"
  : "${AWS_REGION:=$EXPECTED_REGION}"
}

tf_init() { tf init -input=false -reconfigure -backend-config=backend.hcl >/dev/null; }

# A read that tells "the resource does not exist" apart from "this identity could not read it".
#   probe <absent-value> <not-found-regex> <aws args...>
# Prints the output, <absent-value> when AWS answers with a not-found error, or ERROR:<code> (exit 1) for any other
# failure. Swallowing every error used to make an AccessDenied look like a stopped stack ("rds: missing").
probe() {
  local absent="$1" notfound="$2" out err code; shift 2
  err="$(mktemp)"
  if out="$(aws "$@" 2>"$err")"; then rm -f "$err"; printf '%s' "$out"; return 0; fi
  if grep -Eq "$notfound" "$err"; then rm -f "$err"; printf '%s' "$absent"; return 0; fi
  code="$(grep -oE '\(([A-Za-z]+)\)' "$err" | head -1 | tr -d '()')"; rm -f "$err"
  printf 'ERROR:%s' "${code:-unknown}"; return 1
}

read_state() { probe '{"status":"unknown"}' 'ParameterNotFound' ssm get-parameter --name "$STATE_PARAM" --query Parameter.Value --output text; }
get_state() { # for commands that act on the state: an unreadable state parameter stops them
  local s; s="$(read_state)" || die "cannot read ${STATE_PARAM} (${s}); use the operator role (infra/scripts/operator-session.sh)"
  printf '%s\n' "$s"
}
put_state() { # status [startedAt]
  local started="${2:-}"
  mut aws ssm put-parameter --name "$STATE_PARAM" --type String --overwrite \
    --value "$(jq -nc --arg s "$1" --arg at "$started" --arg u "$(date -u +%FT%TZ)" '{status:$s,startedAt:$at,updatedAt:$u}')" >/dev/null
}
rds_status() { probe missing 'DBInstanceNotFound' rds describe-db-instances --db-instance-identifier "$DB_ID" --query 'DBInstances[0].DBInstanceStatus' --output text || true; }

# --- plan checks ----------------------------------------------------------------------------------
# $1 = plan json, $2 = stop|start. Prints offending addresses; returns 1 if there are any.
check_plan() {
  local bad
  if [[ "$2" == stop ]]; then
    bad="$(jq -r --argjson a "$ALLOWED_DESTROY" '.resource_changes[]? | select(.change.actions|index("delete")) | select(.type as $t | ($a|index($t))|not) | .address' "$1")"
  else
    bad="$(jq -r '.resource_changes[]? | select(.change.actions|index("delete")) | .address' "$1")"
  fi
  if [[ -n "$bad" ]]; then
    log "plan would delete resources outside the allowed set:"
    printf '  %s\n' $bad
    return 1
  fi
}

summarise_plan() { jq -r '[.resource_changes[]? | .change.actions | join("+")] | group_by(.) | map("\(.[0])=\(length)") | join(" ")' "$1"; }

# --- DNS ------------------------------------------------------------------------------------------
zone_id() {
  local domain; domain="$(sed -n 's/^domain[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' "$TF_DIR/terraform.tfvars" | head -1)"
  [[ -n "$domain" ]] || die "domain not found in terraform.tfvars"
  aws route53 list-hosted-zones-by-name --dns-name "$domain" --max-items 1 \
    --query "HostedZones[?Name=='${domain}.'].Id | [0]" --output text | sed 's#/hostedzone/##'
}

dns_sync() {
  local zone records batch
  zone="$(zone_id)"; [[ -n "$zone" && "$zone" != None ]] || die "no Route 53 hosted zone for the staging domain (create it, delegate the nameservers, retry)"
  records="$(tf output -json dns_records_to_create)"
  batch="$(jq -c '{Changes: [.[] | {Action:"UPSERT", ResourceRecordSet:{Name:.name, Type:.type, TTL:60,
      ResourceRecords:[{Value: (if .type=="TXT" and (.value|startswith("\"")|not) then "\"\(.value)\"" else .value end)}]}}]}' <<<"$records")"
  mut aws route53 change-resource-record-sets --hosted-zone-id "$zone" --change-batch "$batch" >/dev/null
  log "upserted $(jq length <<<"$records") DNS record(s) in zone ${zone}"
}

dns_remove_api() {
  local zone domain name rec
  zone="$(zone_id)" || return 0; [[ -n "$zone" && "$zone" != None ]] || return 0
  domain="$(sed -n 's/^domain[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' "$TF_DIR/terraform.tfvars" | head -1)"; name="api.${domain}."
  rec="$(aws route53 list-resource-record-sets --hosted-zone-id "$zone" --query "ResourceRecordSets[?Name=='${name}' && Type=='CNAME'] | [0]" --output json)"
  [[ "$rec" != null ]] || return 0
  mut aws route53 change-resource-record-sets --hosted-zone-id "$zone" \
    --change-batch "$(jq -c '{Changes:[{Action:"DELETE",ResourceRecordSet:.}]}' <<<"$rec")" >/dev/null
  log "removed ${name} (the load balancer is gone)"
}

# --- commands -------------------------------------------------------------------------------------
cmd_status() {
  assert_staging
  local unreadable=0 v
  show() { log "$1: $2"; [[ "$2" == ERROR:* ]] && unreadable=$((unreadable + 1)); return 0; }
  v="$(read_state)" || true; show "state parameter " "$v"
  show "rds             " "$(rds_status)"
  v="$(probe '' 'ClusterNotFound' ecs describe-services --cluster "$CLUSTER" --services "${CLUSTER}-api" "${CLUSTER}-worker" --query 'services[?status==`ACTIVE`].[serviceName,runningCount,desiredCount]' --output text)" || true
  [[ "$v" == ERROR:* ]] || v="$(tr '\n' ';' <<<"$v")"
  show "ecs services    " "$v"
  v="$(probe none 'LoadBalancerNotFound' elbv2 describe-load-balancers --names "${CLUSTER}-api" --query 'LoadBalancers[0].State.Code' --output text)" || true
  show "load balancers  " "$v"
  v="$(probe 0 'NatGatewayNotFound' ec2 describe-nat-gateways --filter "Name=tag:Name,Values=${CLUSTER}*" "Name=state,Values=available,pending" --query 'length(NatGateways)' --output text)" || true
  show "nat gateways    " "$v"
  v="$(probe none 'ReplicationGroupNotFound' elasticache describe-replication-groups --replication-group-id "$VALKEY_ID" --query 'ReplicationGroups[0].Status' --output text)" || true
  show "valkey          " "$v"
  if ((unreadable)); then
    log "status INCOMPLETE: ${unreadable} read(s) failed, so the values above do not describe the stack."
    log "Use the operator role: eval \"\$(bash infra/scripts/operator-session.sh <MFA code>)\""
    return 1
  fi
}

cmd_stop() {
  assert_staging
  local st; st="$(get_state)"
  put_state stopping "$(jq -r '.startedAt // ""' <<<"$st")"
  tf_init
  local targets=() addr
  while IFS= read -r addr; do [[ -n "$addr" ]] && targets+=("-target=$addr"); done \
    < <(tf state list | grep -E "$EPHEMERAL_RE" || true)

  if ((${#targets[@]})); then
    log "valkey snapshot ${VALKEY_SNAPSHOT} (kept; not auto-restored)"
    if aws elasticache describe-replication-groups --replication-group-id "$VALKEY_ID" >/dev/null 2>&1; then
      mut aws elasticache delete-snapshot --snapshot-name "$VALKEY_SNAPSHOT" >/dev/null 2>&1 || true
      # A cluster-mode-disabled group cannot be snapshotted by group id; snapshot its first member instead.
      local member; member="$(aws elasticache describe-replication-groups --replication-group-id "$VALKEY_ID" --query 'ReplicationGroups[0].MemberClusters[0]' --output text)"
      mut aws elasticache create-snapshot --cache-cluster-id "$member" --snapshot-name "$VALKEY_SNAPSHOT" >/dev/null
      ((DRY)) || for _ in $(seq 1 60); do
        [[ "$(aws elasticache describe-snapshots --snapshot-name "$VALKEY_SNAPSHOT" --query 'Snapshots[0].SnapshotStatus' --output text)" == available ]] && break
        sleep 10
      done
    fi
    tf plan -destroy -input=false -lock-timeout=120s -out="$TF_DIR/stop.tfplan" "${targets[@]}" >/dev/null
    tf show -json "$TF_DIR/stop.tfplan" >"$TF_DIR/stop.plan.json"
    log "destroy plan: $(summarise_plan "$TF_DIR/stop.plan.json")"
    check_plan "$TF_DIR/stop.plan.json" stop || { rm -f "$TF_DIR/stop.tfplan" "$TF_DIR/stop.plan.json"; put_state partial; die "unexpected resources in the destroy plan; nothing was applied"; }
    if ((DRY)); then log "DRY-RUN: plan verified, not applied"; else tf apply -input=false -lock-timeout=120s "$TF_DIR/stop.tfplan"; fi
    rm -f "$TF_DIR/stop.tfplan" "$TF_DIR/stop.plan.json"
  else
    log "no ephemeral resources in state (already stopped)"
  fi

  dns_remove_api
  case "$(rds_status)" in
    available) mut aws rds stop-db-instance --db-instance-identifier "$DB_ID" >/dev/null; log "rds stop requested" ;;
    stopped|stopping) log "rds already stopped/stopping" ;;
    missing) log "rds not found (stack not provisioned yet)" ;;
    *) log "rds is $(rds_status); not touched" ;;
  esac
  put_state stopped
  ((DRY)) || cmd_status
}

wait_rds() {
  local s deadline=$((SECONDS + ${STAGING_TIMEOUT_RDS:-1800}))
  while ((SECONDS < deadline)); do
    s="$(rds_status)"
    case "$s" in
      available) return 0 ;;
      stopped) aws rds start-db-instance --db-instance-identifier "$DB_ID" >/dev/null ;;
      missing) die "RDS ${DB_ID} does not exist; provision the stack first (runbook section 2)" ;;
      ERROR:*) die "cannot read RDS ${DB_ID} (${s}); use the operator role" ;;
    esac
    sleep 20
  done
  die "RDS did not become available in time"
}

cmd_start() {
  assert_staging
  get_state >/dev/null # refuse before the first write if this identity cannot even read the stack
  put_state starting
  log "starting RDS"
  if ((DRY)); then log "DRY-RUN would start RDS (status now: $(rds_status))"; else wait_rds; fi
  tf_init
  tf plan -input=false -lock-timeout=120s -out="$TF_DIR/start.tfplan" >/dev/null
  tf show -json "$TF_DIR/start.tfplan" >"$TF_DIR/start.plan.json"
  log "start plan: $(summarise_plan "$TF_DIR/start.plan.json")"
  check_plan "$TF_DIR/start.plan.json" start || { rm -f "$TF_DIR/start.tfplan" "$TF_DIR/start.plan.json"; put_state partial; die "the start plan deletes resources; fix the drift first. Nothing was applied"; }
  if ((DRY)); then log "DRY-RUN: plan verified, not applied"; rm -f "$TF_DIR/start.tfplan" "$TF_DIR/start.plan.json"; return 0; fi
  tf apply -input=false -lock-timeout=120s "$TF_DIR/start.tfplan"
  rm -f "$TF_DIR/start.tfplan" "$TF_DIR/start.plan.json"
  dns_sync || log "WARNING: DNS sync failed; run dns-sync once the Route 53 zone is delegated"

  local api_td worker_td
  api_td="$(aws ecs describe-services --cluster "$CLUSTER" --services "${CLUSTER}-api" --query 'services[0].taskDefinition' --output text)"
  worker_td="$(aws ecs describe-services --cluster "$CLUSTER" --services "${CLUSTER}-worker" --query 'services[0].taskDefinition' --output text)"
  bash "$HERE/wait-ecs-rollout.sh" "$CLUSTER" "${CLUSTER}-api=${api_td}" "${CLUSTER}-worker=${worker_td}" || { put_state partial; die "ECS rollout did not complete"; }
  verify_running || { put_state partial; die "post-start verification failed"; }
  put_state running "$(date -u +%FT%TZ)"
  log "staging is RUNNING. It stops itself after ${MAX_HOURS}h (guard) unless you stop it first."
}

verify_running() {
  local alb host rc=0 ready
  alb="$(tf output -json dns_records_to_create 2>/dev/null | jq -r '.[] | select(.type=="CNAME" and (.name|startswith("api."))) | .value' | head -1 || true)"
  # The API host is always api.<domain>. (A URL in tfvars carries a path, so it is not parsed for the host.)
  host="api.$(sed -n 's/^domain[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' "$TF_DIR/terraform.tfvars" | head -1)"
  local resolve=(); [[ -n "$alb" ]] && resolve=(--connect-to "${host}:443:${alb}:443")
  curl -fsS --retry 6 --retry-delay 10 "${resolve[@]}" "https://${host}/api/v1/health" >/dev/null && log "verify: /api/v1/health 200 over HTTPS" || { log "verify: health FAILED"; rc=1; }
  ready="$(curl -fsS --retry 6 --retry-delay 10 "${resolve[@]}" "https://${host}/api/v1/system/health/readiness" 2>/dev/null || true)"
  [[ -n "$ready" ]] || ready='{}'
  case "$(jq -r '.status // .data.status // empty' <<<"$ready" 2>/dev/null)" in ok|busy) log "verify: readiness ok (database + Redis wired)" ;; *) log "verify: readiness FAILED"; rc=1 ;; esac
  log "verify: socket.io path HTTP $(curl -s -o /dev/null -w '%{http_code}' "${resolve[@]}" "https://${host}/socket.io/?EIO=4&transport=polling" || echo 000) (informational; authenticated WebSocket is exercised by the test run)"
  return "$rc"
}

cmd_guard() {
  assert_staging
  local st status started age
  st="$(get_state)"; status="$(jq -r '.status' <<<"$st")"; started="$(jq -r '.startedAt // ""' <<<"$st")"
  if [[ "$status" == running && -n "$started" ]]; then
    age=$(( ($(date -u +%s) - $(date -u -d "$started" +%s)) / 3600 ))
    if ((age >= MAX_HOURS)); then log "staging has been running ${age}h (limit ${MAX_HOURS}h): stopping"; cmd_stop; return; fi
    log "running ${age}h of ${MAX_HOURS}h"
  elif [[ "$status" != starting && "$status" != stopping && "$(rds_status)" == available ]]; then
    log "AWS restarted the stopped database: stopping it again"
    mut aws rds stop-db-instance --db-instance-identifier "$DB_ID" >/dev/null
  else
    log "nothing to do (state ${status}, rds $(rds_status))"
  fi
}

main() {
  local cmd="${1:-}"; shift || true
  for a in "$@"; do [[ "$a" == "--dry-run" ]] && DRY=1; done
  case "$cmd" in
    status) cmd_status ;;
    start) cmd_start ;;
    stop) cmd_stop ;;
    guard) cmd_guard ;;
    dns-sync) assert_staging; tf_init; dns_sync ;;
    *) echo "usage: staging-power.sh status|start|stop|guard|dns-sync [--dry-run]" >&2; exit 64 ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
