#!/usr/bin/env bash
# Offline test for infra/scripts/staging-power.sh. A fake `aws` and `terraform` replay scripted answers and log every
# call, so it needs no AWS account and proves: the staging-only guards, which resources a stop may touch, that a plan
# deleting anything persistent is refused, and that --dry-run makes no mutating call.
#   bash infra/scripts/tests/staging-power.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../staging-power.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
pass=0; failn=0
ok() { pass=$((pass + 1)); printf '  ok   %s\n' "$1"; }
bad() { failn=$((failn + 1)); printf '  FAIL %s\n' "$1"; }
expect() { if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }

mkdir -p "$TMP/bin" "$TMP/staging"
cat >"$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "aws $*" >>"$CALLS"
# FAKE_DENY=1: every read except STS fails the way a hardened IAM user does (AccessDenied, exit 254).
if [[ -n "${FAKE_DENY:-}" && "$*" != *"sts get-caller-identity"* ]]; then
  echo "aws: [ERROR]: An error occurred (AccessDenied) when calling the X operation: not authorized" >&2; exit 254
fi
if [[ -n "${FAKE_RDS_MISSING:-}" && "$*" == *"rds describe-db-instances"* ]]; then
  echo "aws: [ERROR]: An error occurred (DBInstanceNotFound) when calling the DescribeDBInstances operation: DBInstance zt-staging-pg not found." >&2; exit 254
fi
case "$*" in
  *"sts get-caller-identity"*) echo "${FAKE_ACCOUNT:-270370109141}" ;;
  *"ssm get-parameter"*) if [[ -n "${FAKE_STATE:-}" ]]; then echo "$FAKE_STATE"; else echo '{"status":"running","startedAt":"2026-01-01T00:00:00Z"}'; fi ;;
  *"rds describe-db-instances"*) echo "${FAKE_RDS:-available}" ;;
  *"elasticache describe-replication-groups"*) echo available ;;
  *"elasticache describe-snapshots"*) echo available ;;
  *"route53 list-hosted-zones-by-name"*) echo "Z123" ;;
  *"route53 list-resource-record-sets"*) echo null ;;
  *) : ;;
esac
EOF
cat >"$TMP/bin/terraform" <<'EOF'
#!/usr/bin/env bash
echo "terraform $*" >>"$CALLS"
case "$*" in
  *"state list"*) cat "$FAKE_STATE_LIST" ;;
  *" show -json"*) cat "$FAKE_PLAN_JSON" ;;
  *"output -json dns_records_to_create"*) echo '[]' ;;
  *) : ;;
esac
EOF
chmod +x "$TMP/bin/aws" "$TMP/bin/terraform"
export PATH="$TMP/bin:$PATH" CALLS="$TMP/calls" AWS_REGION=eu-central-1
export STAGING_TF_DIR="$TMP/staging"
echo 'terraform {}' >"$TMP/staging/main.tf"
echo 'bucket = "zt-staging-tfstate-270370109141"' >"$TMP/staging/backend.hcl"
printf 'domain = "example-staging.test"\n' >"$TMP/staging/terraform.tfvars"

cat >"$TMP/state.txt" <<'EOF'
module.platform.module.ecs.aws_ecs_service.api
module.platform.module.ecs.aws_ecs_service.worker
module.platform.module.ecs.aws_appautoscaling_target.this["api"]
module.platform.module.ecs.aws_appautoscaling_policy.cpu["api"]
module.platform.module.waf.aws_wafv2_web_acl.this
module.platform.module.waf.aws_cloudwatch_log_group.waf
module.platform.module.alb.aws_lb.this
module.platform.module.alb.aws_lb_listener.https
module.platform.module.alb.aws_lb_listener.http
module.platform.module.elasticache.aws_elasticache_replication_group.this
module.platform.module.network.aws_nat_gateway.this[0]
module.platform.module.network.aws_eip.nat[0]
module.platform.module.network.aws_route.app_default[0]
module.platform.module.rds.aws_db_instance.this
module.platform.module.s3_uploads.aws_s3_bucket.this
module.platform.module.kms.aws_kms_key.data
module.platform.module.secrets.aws_secretsmanager_secret.app
module.platform.module.alb.aws_acm_certificate.api
module.platform.module.alb.aws_lb_target_group.api
module.platform.module.ecr.aws_ecr_repository.this
module.platform.module.network.aws_vpc.this
module.platform.module.ecs.aws_ecs_cluster.this
module.platform.module.ecs.aws_ecs_task_definition.api
module.platform.module.elasticache.random_password.auth
EOF
export FAKE_STATE_LIST="$TMP/state.txt"

plan() { # name, then "type:action" pairs
  local f="$TMP/$1.json"; shift
  local items=""; for p in "$@"; do items+="{\"address\":\"x.${p%%:*}\",\"type\":\"${p%%:*}\",\"change\":{\"actions\":[\"${p##*:}\"]}},"; done
  printf '{"resource_changes":[%s]}' "${items%,}" >"$f"; echo "$f"
}

echo "guards"
out="$(FAKE_ACCOUNT=111122223333 bash "$SCRIPT" status 2>&1)"; rc=$?
expect "wrong account is refused" "$rc" 1; [[ "$out" == *"is not 270370109141"* ]] && ok "says why" || bad "says why"
out="$(AWS_REGION=us-east-1 bash "$SCRIPT" status 2>&1)"; rc=$?; expect "wrong region is refused" "$rc" 1
echo 'bucket = "zt-production-tfstate-270370109141"' >"$TMP/staging/backend.hcl"
out="$(bash "$SCRIPT" stop --dry-run 2>&1)"; rc=$?; expect "a production state bucket is refused" "$rc" 1
echo 'bucket = "zt-staging-tfstate-270370109141"' >"$TMP/staging/backend.hcl"
out="$(STAGING_TF_DIR="$TMP" bash "$SCRIPT" stop --dry-run 2>&1)"; rc=$?; expect "a non-staging directory is refused" "$rc" 1
out="$(bash "$SCRIPT" nonsense 2>&1)"; rc=$?; expect "unknown command is a usage error" "$rc" 64

echo "ephemeral selection"
source "$SCRIPT"; set +e
sel="$(grep -E "$EPHEMERAL_RE" "$TMP/state.txt" | wc -l | tr -d ' ')"
expect "selects exactly the 13 ephemeral addresses" "$sel" 13
for keep in aws_db_instance aws_s3_bucket aws_kms_key aws_secretsmanager_secret aws_acm_certificate aws_lb_target_group aws_ecr_repository aws_vpc aws_ecs_cluster aws_ecs_task_definition random_password; do
  grep -E "$EPHEMERAL_RE" "$TMP/state.txt" | grep -q "$keep" && bad "must not select $keep" || ok "never selects $keep"
done

echo "plan checks"
check_plan "$(plan p1 aws_ecs_service:delete aws_lb:delete aws_nat_gateway:delete aws_elasticache_replication_group:delete aws_wafv2_web_acl:delete)" stop >/dev/null 2>&1 && ok "stop: ephemeral deletes pass" || bad "stop: ephemeral deletes pass"
check_plan "$(plan p1b aws_cloudwatch_dashboard:delete aws_cloudwatch_log_data_protection_policy:delete aws_route:delete)" stop >/dev/null 2>&1 && ok "stop: dashboard and log-policy deletes pass" || bad "stop: dashboard and log-policy deletes pass"
check_plan "$(plan p1c aws_cloudwatch_log_group:delete)" stop >/dev/null 2>&1 && ok "stop: WAF log group (the only allowed log group type) passes" || bad "stop: log group"
check_plan "$(plan p2 aws_ecs_service:delete aws_db_instance:delete)" stop >/dev/null 2>&1 && bad "stop must refuse an RDS delete" || ok "stop refuses an RDS delete"
check_plan "$(plan p3 aws_s3_bucket:delete)" stop >/dev/null 2>&1 && bad "stop must refuse an S3 delete" || ok "stop refuses an S3 delete"
check_plan "$(plan p4 aws_kms_key:delete)" stop >/dev/null 2>&1 && bad "stop must refuse a KMS delete" || ok "stop refuses a KMS delete"
check_plan "$(plan p5 aws_lb:create aws_ecs_service:create aws_secretsmanager_secret_version:update)" start >/dev/null 2>&1 && ok "start: creates and updates pass" || bad "start: creates and updates pass"
check_plan "$(plan p6 aws_lb:create aws_db_instance:delete)" start >/dev/null 2>&1 && bad "start must refuse any delete" || ok "start refuses any delete"

echo "dry run makes no mutating call"
cp "$(plan ok1 aws_ecs_service:delete aws_lb:delete)" "$TMP/dry.json"; export FAKE_PLAN_JSON="$TMP/dry.json"; : >"$CALLS"
out="$(bash "$SCRIPT" stop --dry-run 2>&1)"; rc=$?
expect "stop --dry-run succeeds" "$rc" 0
mutating='stop-db-instance|start-db-instance|create-snapshot|delete-snapshot|put-parameter|change-resource-record-sets|terraform apply'
grep -Eq "$mutating" "$CALLS" && bad "dry run made a mutating call: $(grep -E "$mutating" "$CALLS" | head -1)" || ok "no mutating aws/terraform call"
grep -q "plan -destroy" "$CALLS" && ok "the destroy plan was still produced and checked" || bad "destroy plan missing"

echo "a bad destroy plan aborts before apply"
cp "$(plan bad1 aws_ecs_service:delete aws_db_instance:delete)" "$TMP/dry.json"; : >"$CALLS"
out="$(bash "$SCRIPT" stop 2>&1)"; rc=$?
expect "stop aborts" "$rc" 1
grep -q "terraform apply" "$CALLS" && bad "applied a refused plan" || ok "nothing applied"
grep -q "stop-db-instance" "$CALLS" && bad "stopped RDS after a refused plan" || ok "RDS untouched"

echo "valkey snapshot"
grep -q "create-snapshot --replication-group-id" "$SCRIPT" && bad "snapshot by replication group id (rejected by cluster-mode-disabled groups)" || ok "snapshots a member cache cluster, not the group id"

echo "verify host"
grep -q 'https://\(api' "$SCRIPT" && bad "host parsed from a URL (picks up the path)" || ok "API host is api.<domain>, not parsed from a URL"

echo "guard"
: >"$CALLS"; out="$(FAKE_STATE='{"status":"running","startedAt":"'"$(date -u +%FT%TZ)"'"}' bash "$SCRIPT" guard 2>&1)"
grep -q "stop-db-instance" "$CALLS" && bad "guard stopped a fresh session" || ok "guard leaves a fresh session alone"
: >"$CALLS"; out="$(FAKE_STATE='{"status":"stopped"}' FAKE_RDS=available bash "$SCRIPT" guard 2>&1)"; echo "$out" | tail -3
grep -q "stop-db-instance" "$CALLS" && ok "guard re-stops an RDS AWS restarted" || bad "guard re-stop"

echo "unreadable AWS is not reported as a stopped stack"
out="$(FAKE_DENY=1 bash "$SCRIPT" status 2>&1)"; rc=$?
expect "status fails when reads are denied" "$rc" 1
[[ "$out" == *"rds             : ERROR:AccessDenied"* ]] && ok "rds shows ERROR:AccessDenied" || bad "rds shows ERROR:AccessDenied"
[[ "$out" == *"rds             : missing"* || "$out" == *"valkey          : none"* || "$out" == *"load balancers  : none"* ]] && bad "denied reads printed as absent resources" || ok "denied reads are never printed as missing/none"
[[ "$out" == *"status INCOMPLETE"* ]] && ok "says the status is incomplete" || bad "says the status is incomplete"
out="$(FAKE_RDS_MISSING=1 bash "$SCRIPT" status 2>&1)"; rc=$?
expect "a genuinely absent RDS is still a successful status" "$rc" 0
[[ "$out" == *"rds             : missing"* ]] && ok "absent RDS shows missing" || bad "absent RDS shows missing"
: >"$CALLS"; out="$(FAKE_DENY=1 bash "$SCRIPT" guard 2>&1)"; rc=$?
expect "guard refuses when the state cannot be read" "$rc" 1
grep -q "stop-db-instance" "$CALLS" && bad "guard acted on an unreadable state" || ok "guard made no change"
[[ "$out" == *"cannot read /ziyaratech/staging/power-state"* ]] && ok "guard says why" || bad "guard says why"
: >"$CALLS"; out="$(FAKE_DENY=1 bash "$SCRIPT" start 2>&1)"; rc=$?
expect "start refuses when the state cannot be read" "$rc" 1
grep -Eq "start-db-instance|terraform apply" "$CALLS" && bad "start mutated with unreadable AWS" || ok "start made no change"
: >"$CALLS"; out="$(FAKE_DENY=1 bash "$SCRIPT" stop 2>&1)"; rc=$?
expect "stop refuses when the state cannot be read" "$rc" 1
grep -Eq "stop-db-instance|terraform apply|terraform plan" "$CALLS" && bad "stop acted with unreadable AWS" || ok "stop made no change"

printf '\nstaging-power: %d passed, %d failed\n' "$pass" "$failn"
[[ "$failn" -eq 0 ]]
