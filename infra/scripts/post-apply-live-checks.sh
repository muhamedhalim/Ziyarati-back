#!/usr/bin/env bash
# Read-only live checks that reproduce the 2026-11-11 audit's AWS findings (R4-3).
# Calls only Describe/List/Get APIs (plus IAM policy simulation and one anonymous HTTPS GET to the raw ALB
# hostname) and prints names, dates and flags - never secret values. infra/scripts/tests/post-apply-live-checks.test.sh
# fails if a mutating AWS call is ever added.
# Usage: AWS_REGION=eu-central-1 bash infra/scripts/post-apply-live-checks.sh
#        SECTIONS=readiness bash infra/scripts/post-apply-live-checks.sh        # only the R023 readiness checks
#        SECTIONS=readiness WITH_PLAN=1 bash ...                                # + read-only drift plan (-lock=false)
# The R023 section (specs/023 readiness finalization, 2026-12-15) records the live facts the readiness report
# needs: RDS Multi-AZ / pending changes / encryption / force_ssl, backup plan + jobs + copies + restore-test
# validation, the freshness-alarm metric, ECS deployment safety, NAT, Valkey, KMS, S3 and staging. With
# WITH_PLAN=1 it also runs `terraform plan -lock=false` (never apply, never a state lock) and pipes the plan to
# tf-plan-guard.cjs in report mode; the temporary plan file is deleted on exit.
set -uo pipefail
# Git Bash (MSYS) rewrites leading-slash arguments such as /aws/ecs/... into Windows paths; keep them literal.
export MSYS_NO_PATHCONV=1
R="${AWS_REGION:-eu-central-1}"
ENVN="${ENVIRONMENT:-production}"
say() { printf '\n== %s\n' "$1"; }
SECTIONS="${SECTIONS:-all}"
run() { "$@" 2>&1 || echo "(call failed: $1 $2 $3)"; }

if [[ "$SECTIONS" != readiness ]]; then
say "F-01 Valkey token last modified (rotate at least every 90 days)"
run aws elasticache describe-replication-groups --region "$R" \
  --query 'ReplicationGroups[].[ReplicationGroupId,AuthTokenLastModifiedDate]' --output text

say "F-02 IAM users, access keys, MFA devices (goal: no active static admin key)"
for u in $(aws iam list-users --query 'Users[].UserName' --output text); do
  echo "user $u"
  run aws iam list-access-keys --user-name "$u" --query 'AccessKeyMetadata[].[AccessKeyId,Status,CreateDate]' --output text
  run aws iam list-mfa-devices --user-name "$u" --query 'MFADevices[].SerialNumber' --output text
done

say "F-07 MFA settings present in the live API task definition (names only)"
run aws ecs describe-task-definition --region "$R" --task-definition "zt-$ENVN-api" \
  --query 'taskDefinition.containerDefinitions[0].environment[?starts_with(name,`MFA_`)||name==`FIELD_ENCRYPTION_MODE`||name==`MALWARE_SCAN_MODE`].name' --output text

say "F-23 API container health check"
run aws ecs describe-task-definition --region "$R" --task-definition "zt-$ENVN-api" \
  --query 'taskDefinition.containerDefinitions[0].healthCheck.command' --output text

say "F-15 WAF rate rules: action per rule"
for id in $(aws wafv2 list-web-acls --scope REGIONAL --region "$R" --query 'WebACLs[].Id' --output text); do
  name=$(aws wafv2 list-web-acls --scope REGIONAL --region "$R" --query "WebACLs[?Id=='$id'].Name" --output text)
  run aws wafv2 get-web-acl --scope REGIONAL --region "$R" --name "$name" --id "$id" \
    --query 'WebACL.Rules[].[Name,to_string(Action),to_string(OverrideAction)]' --output text | sed 's/EdgeProxy.*//'
done

say "F-14 RDS availability and backups"
run aws rds describe-db-instances --region "$R" \
  --query 'DBInstances[].[DBInstanceIdentifier,MultiAZ,DBInstanceClass,BackupRetentionPeriod,PubliclyAccessible]' --output text

say "F-05 backup vault lock"
run aws backup list-backup-vaults --region "$R" \
  --query 'BackupVaultList[].[BackupVaultName,Locked,MinRetentionDays]' --output text

say "F-11 secret rotation and last change (no values)"
run aws secretsmanager list-secrets --region "$R" \
  --query 'SecretList[].[Name,RotationEnabled,LastChangedDate]' --output text

say "F-53 alarms in ALARM state"
run aws cloudwatch describe-alarms --region "$R" --state-value ALARM --query 'MetricAlarms[].[AlarmName,StateUpdatedTimestamp]' --output text

say "F-04 SNS subscriptions pending confirmation"
for t in $(aws sns list-topics --region "$R" --query 'Topics[].TopicArn' --output text); do
  run aws sns list-subscriptions-by-topic --region "$R" --topic-arn "$t" \
    --query 'Subscriptions[?SubscriptionArn==`PendingConfirmation`].[TopicArn,Protocol]' --output text
done

say "F-36 GitHub plan-role trust subjects"
run aws iam get-role --role-name "zt-$ENVN-tf-plan" \
  --query 'Role.AssumeRolePolicyDocument.Statement[].Condition' --output json

say "F-09 API task role: object-version purge rights (names only)"
run aws iam get-role-policy --role-name "zt-$ENVN-api-task" --policy-name storage-email \
  --query 'PolicyDocument.Statement[].Action' --output json | grep -o 'DeleteObjectVersion\|GetObjectTagging' | sort -u

# ---- 019 audit (SIA-03..SIA-23): the "Verification method" of each IaC-ready finding. ----
N="zt-$ENVN"

say "SIA-03 paging topic subscriptions (protocol + state only) and the alarm-paging rule"
run aws sns list-subscriptions-by-topic --region "$R" \
  --topic-arn "$(aws sns list-topics --region "$R" --query "Topics[?ends_with(TopicArn,':$N-paging')].TopicArn | [0]" --output text)" \
  --query 'Subscriptions[].[Protocol,starts_with(SubscriptionArn,`arn:`)]' --output text
run aws events describe-rule --region "$R" --name "$N-page-on-critical-alarm" --query '[Name,State]' --output text

say "SIA-12 detection services and operator guardrails (expect: hub ARN, recorder, ECR ENABLED, policy 'guardrails')"
run aws securityhub describe-hub --region "$R" --query 'HubArn' --output text
run aws configservice describe-configuration-recorder-status --region "$R" --query 'ConfigurationRecordersStatus[].[name,recording]' --output text
run aws inspector2 batch-get-account-status --region "$R" --query 'accounts[].resourceState.ecr.status' --output text
run aws iam list-role-policies --role-name "$N-operator" --query 'PolicyNames' --output text

say "SIA-13 WAF manual-block IP set (rules per web ACL are listed under F-15 above)"
run aws wafv2 list-ip-sets --scope REGIONAL --region "$R" --query "IPSets[?Name=='$N-manual-block'].Name" --output text

say "SIA-14 data-subnet NACL rules, DNS Firewall association, data ACCEPT flow logs"
run aws ec2 describe-network-acls --region "$R" --filters "Name=default,Values=false" \
  --query 'NetworkAcls[].Entries[?RuleAction==`allow`].[Egress,Protocol,PortRange.From,PortRange.To,CidrBlock]' --output text
run aws route53resolver list-firewall-rule-group-associations --region "$R" \
  --query 'FirewallRuleGroupAssociations[].[Name,Status,MutationProtection]' --output text
run aws ec2 describe-flow-logs --region "$R" --query 'FlowLogs[].[ResourceId,TrafficType,FlowLogStatus]' --output text

say "SIA-15 ALB HTTPS default action (expect fixed-response 404) and host rule"
ALB=$(aws elbv2 describe-load-balancers --region "$R" --query "LoadBalancers[?LoadBalancerName=='$N-api'].LoadBalancerArn | [0]" --output text 2>/dev/null)
L443=$(aws elbv2 describe-listeners --region "$R" --load-balancer-arn "$ALB" --query 'Listeners[?Port==`443`].ListenerArn | [0]' --output text 2>/dev/null)
run aws elbv2 describe-rules --region "$R" --listener-arn "$L443" \
  --query 'Rules[].[Priority,Actions[0].Type,Actions[0].FixedResponseConfig.StatusCode,join(`,`,Conditions[].HostHeaderConfig.Values[])]' --output text
if [[ -n "$ALB" && "$ALB" != "None" ]]; then
  DNS=$(aws elbv2 describe-load-balancers --region "$R" --load-balancer-arns "$ALB" --query 'LoadBalancers[0].DNSName' --output text)
  echo "raw ELB hostname answers HTTP $(curl -sk -o /dev/null -w '%{http_code}' "https://$DNS/api/v1/health" || echo '?') (expect 404)"
fi

say "SIA-18 GuardDuty Runtime Monitoring + read-only root filesystem"
DET=$(aws guardduty list-detectors --region "$R" --query 'DetectorIds[0]' --output text 2>/dev/null)
run aws guardduty get-detector --region "$R" --detector-id "$DET" \
  --query 'Features[?Name==`RUNTIME_MONITORING`].[Status,AdditionalConfiguration[].[Name,Status]]' --output text
run aws ecs describe-task-definition --region "$R" --task-definition "$N-api" \
  --query 'taskDefinition.containerDefinitions[].[name,readonlyRootFilesystem]' --output text

say "SIA-19 API role may NOT purge object versions (expect implicitDeny)"
ACCT=$(aws sts get-caller-identity --query Account --output text 2>/dev/null)
run aws iam simulate-principal-policy --policy-source-arn "arn:aws:iam::$ACCT:role/$N-api-task" \
  --action-names s3:DeleteObjectVersion --query 'EvaluationResults[].[EvalActionName,EvalDecision]' --output text

say "SIA-21 log retention (expect >= 90) and the API log data-protection policy"
run aws logs describe-log-groups --region "$R" --log-group-name-prefix "/ziyaratech/$ENVN/" \
  --query 'logGroups[].[logGroupName,retentionInDays]' --output text
run aws logs get-data-protection-policy --region "$R" --log-group-identifier "/ziyaratech/$ENVN/api" \
  --query '[logGroupIdentifier,lastUpdatedTime]' --output text  # the API has no policyName field

say "SIA-23 bastion patch association and patch state (state appears after the next start)"
run aws ssm list-associations --region "$R" \
  --association-filter-list "key=Name,value=AWS-RunPatchBaseline" --query 'Associations[].[AssociationName,Overview.Status]' --output text
IID=$(aws ec2 describe-instances --region "$R" --filters "Name=tag:Name,Values=$N-dbaccess" --query 'Reservations[].Instances[0].InstanceId | [0]' --output text 2>/dev/null)
run aws ssm describe-instance-patch-states --region "$R" --instance-ids "$IID" \
  --query 'InstancePatchStates[].[InstanceId,MissingCount,FailedCount,OperationEndTime]' --output text

fi # legacy sections

# ---- R023 readiness finalization (specs/023-infrastructure-readiness-dr). Names, flags, dates; no secrets. ----
N="zt-$ENVN"
SINCE14="$(date -u -d '14 days ago' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-14d +%Y-%m-%dT%H:%M:%SZ)"
SINCE45="$(date -u -d '45 days ago' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-45d +%Y-%m-%dT%H:%M:%SZ)"

say "R023-ID caller (must be the operator role, read-only use)"
run aws sts get-caller-identity --query Arn --output text

say "R023-RDS instance: AZ, Multi-AZ, pending changes, engine, encryption, windows, restorable time"
run aws rds describe-db-instances --region "$R" --db-instance-identifier "$N-pg" --query 'DBInstances[0].{status:DBInstanceStatus,class:DBInstanceClass,engine:EngineVersion,az:AvailabilityZone,multiAZ:MultiAZ,secondaryAZ:SecondaryAvailabilityZone,pending:PendingModifiedValues,storage:AllocatedStorage,maxStorage:MaxAllocatedStorage,encrypted:StorageEncrypted,kms:KmsKeyId,public:PubliclyAccessible,deletionProtection:DeletionProtection,retention:BackupRetentionPeriod,backupWindow:PreferredBackupWindow,maintenance:PreferredMaintenanceWindow,latestRestorable:LatestRestorableTime,paramGroup:DBParameterGroups[0].[DBParameterGroupName,ParameterApplyStatus]}' --output json
run aws rds describe-pending-maintenance-actions --region "$R" --query 'PendingMaintenanceActions[].PendingMaintenanceActionDetails[].[Action,AutoAppliedAfterDate,CurrentApplyDate,Description]' --output text
PG=$(aws rds describe-db-instances --region "$R" --db-instance-identifier "$N-pg" --query 'DBInstances[0].DBParameterGroups[0].DBParameterGroupName' --output text 2>/dev/null)
say "R023-RDS-TLS rds.force_ssl in the live parameter group (expect 1)"
run aws rds describe-db-parameters --region "$R" --db-parameter-group-name "$PG" --query "Parameters[?ParameterName=='rds.force_ssl'].[ParameterName,ParameterValue,Source]" --output text
say "R023-RDS-SNAPSHOTS manual snapshots (names, dates)"
run aws rds describe-db-snapshots --region "$R" --db-instance-identifier "$N-pg" --snapshot-type manual --query 'DBSnapshots[].[DBSnapshotIdentifier,SnapshotCreateTime,Encrypted]' --output text

say "R023-BACKUP-PLAN rules: schedule (expect cron(30 3 * * ? *) for RDS), retention, copy actions"
for id in $(aws backup list-backup-plans --region "$R" --query "BackupPlansList[?starts_with(BackupPlanName,'$N')].BackupPlanId" --output text 2>/dev/null); do
  run aws backup get-backup-plan --region "$R" --backup-plan-id "$id" --query 'BackupPlan.{plan:BackupPlanName,rules:Rules[].{rule:RuleName,schedule:ScheduleExpression,startWindow:StartWindowMinutes,deleteAfter:Lifecycle.DeleteAfterDays,copies:CopyActions[].{to:DestinationBackupVaultArn,deleteAfter:Lifecycle.DeleteAfterDays}}}' --output json
done
say "R023-BACKUP-JOBS last 14 days: state, start time, resource type (expect one COMPLETED RDS job per day)"
run aws backup list-backup-jobs --region "$R" --by-created-after "$SINCE14" --query 'BackupJobs[].[ResourceType,State,CreationDate,CompletionDate,StatusMessage]' --output text
say "R023-COPY-JOBS last 14 days (air-gapped / DR copies)"
run aws backup list-copy-jobs --region "$R" --by-created-after "$SINCE14" --query 'CopyJobs[].[ResourceType,State,CreationDate,DestinationBackupVaultArn,StatusMessage]' --output text
say "R023-VAULTS recovery points per vault (count, newest)"
for v in $(aws backup list-backup-vaults --region "$R" --query 'BackupVaultList[].BackupVaultName' --output text 2>/dev/null); do
  echo "vault $v"
  run aws backup list-recovery-points-by-backup-vault --region "$R" --backup-vault-name "$v" --query 'length(RecoveryPoints) && [length(RecoveryPoints), max_by(RecoveryPoints,&CreationDate).[ResourceType,CreationDate,Status]]' --output json
done
for v in $(aws backup list-backup-vaults --region "$R" --by-vault-type LOGICALLY_AIR_GAPPED_BACKUP_VAULT --query 'BackupVaultList[].BackupVaultName' --output text 2>/dev/null); do
  echo "air-gapped vault $v"
  run aws backup list-recovery-points-by-backup-vault --region "$R" --backup-vault-name "$v" --query 'RecoveryPoints[].[ResourceType,CreationDate,Status]' --output text
done
say "R023-RESTORE-TESTS last 45 days: status and VALIDATION status (a restore proves nothing about the data without it)"
run aws backup list-restore-testing-plans --region "$R" --query 'RestoreTestingPlans[].[RestoreTestingPlanName,ScheduleExpression,LastExecutionTime]' --output text
run aws backup list-restore-jobs --region "$R" --by-created-after "$SINCE45" --query 'RestoreJobs[].[ResourceType,Status,ValidationStatus,CreationDate,CompletionDate,StatusMessage]' --output text
say "R023-FRESHNESS-METRIC (prerequisite of enable_backup_freshness_alarm: these exact dimensions must exist)"
run aws cloudwatch list-metrics --region "$R" --namespace AWS/Backup --metric-name NumberOfBackupJobsCompleted --query 'Metrics[].Dimensions' --output json

say "R023-ALARMS count, any in ALARM, backup/ECS-deployment/composite alarms present"
run aws cloudwatch describe-alarms --region "$R" --alarm-name-prefix "$N" --query 'length(MetricAlarms)' --output text
run aws cloudwatch describe-alarms --region "$R" --state-value ALARM --query 'MetricAlarms[].[AlarmName,StateUpdatedTimestamp]' --output text
run aws cloudwatch describe-alarms --region "$R" --alarm-types CompositeAlarm --query 'CompositeAlarms[].[AlarmName,StateValue]' --output text
run aws cloudwatch describe-alarms --region "$R" --query "MetricAlarms[?contains(AlarmName,'backup') || contains(AlarmName,'restore') || contains(AlarmName,'latency') || contains(AlarmName,'replication-lag')].[AlarmName,StateValue]" --output text

say "R023-ECS services: tasks, circuit breaker, deployment alarms (rollback on alarm), AZ rebalancing"
run aws ecs describe-services --region "$R" --cluster "$N" --services "$N-api" "$N-worker" --query 'services[].{name:serviceName,desired:desiredCount,running:runningCount,taskDef:taskDefinition,breaker:deploymentConfiguration.deploymentCircuitBreaker,alarms:deploymentConfiguration.alarms,azRebalancing:availabilityZoneRebalancing}' --output json
run aws ssm get-parameter --region "$R" --name "/ziyaratech/$ENVN/last-good-sha" --query 'Parameter.[Value,LastModifiedDate]' --output text
run aws ecs list-task-definitions --region "$R" --family-prefix "$N-restore-validator" --query 'taskDefinitionArns' --output text

say "R023-NAT gateways (expect exactly 1, owner decision 2026-12-14) and app-subnet default routes"
run aws ec2 describe-nat-gateways --region "$R" --filter Name=state,Values=available,pending --query 'NatGateways[].[NatGatewayId,SubnetId,State,ConnectivityType]' --output text

say "R023-VALKEY failover, Multi-AZ, encryption, node roles"
run aws elasticache describe-replication-groups --region "$R" --replication-group-id "$N-valkey" --query 'ReplicationGroups[0].{status:Status,failover:AutomaticFailover,multiAZ:MultiAZ,transit:TransitEncryptionEnabled,atRest:AtRestEncryptionEnabled,snapshotDays:SnapshotRetentionLimit,nodes:NodeGroups[0].NodeGroupMembers[].[CacheClusterId,CurrentRole,PreferredAvailabilityZone]}' --output json

say "R023-KMS region-bound keys (DR design input), state, rotation"
for a in "alias/$N-data" "alias/$N-patient-identifiers"; do
  echo "key $a"
  run aws kms describe-key --region "$R" --key-id "$a" --query 'KeyMetadata.[KeyState,MultiRegion,KeyManager]' --output text
  run aws kms get-key-rotation-status --region "$R" --key-id "$a" --query 'KeyRotationEnabled' --output text
done

say "R023-S3 uploads bucket: versioning, public access block, default encryption"
for b in $(aws s3api list-buckets --query "Buckets[?starts_with(Name,'$N-uploads')].Name" --output text 2>/dev/null); do
  echo "bucket $b"
  run aws s3api get-bucket-versioning --bucket "$b" --query 'Status' --output text
  run aws s3api get-public-access-block --bucket "$b" --query 'PublicAccessBlockConfiguration' --output json
  run aws s3api get-bucket-encryption --bucket "$b" --query 'ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm' --output text
done

say "R023-STAGING is any staging stack running in this account (on-demand; expect none between rehearsals)"
run aws rds describe-db-instances --region "$R" --query "DBInstances[?starts_with(DBInstanceIdentifier,'zt-staging')].[DBInstanceIdentifier,DBInstanceStatus,MultiAZ]" --output text
run aws ecs list-clusters --region "$R" --query "clusterArns[?contains(@,'zt-staging')]" --output text

if [[ "${WITH_PLAN:-0}" == "1" ]]; then
  say "R023-DRIFT read-only plan of environments/$ENVN (-lock=false; never applies)"
  ROOT="$(cd "$(dirname "$0")/../terraform/environments/$ENVN" && pwd)"
  ACCT=$(aws sts get-caller-identity --query Account --output text 2>/dev/null)
  PLANDIR="$(mktemp -d)"; trap 'rm -rf "$PLANDIR"' EXIT # the plan file holds secret values: never keep it
  if terraform -chdir="$ROOT" init -input=false -reconfigure -backend-config="bucket=zt-$ENVN-tfstate-$ACCT" \
       -backend-config="region=$R" -backend-config="key=platform/$R/terraform.tfstate" >/dev/null 2>&1; then
    TF_VAR_account_id="$ACCT" terraform -chdir="$ROOT" plan -input=false -lock=false -no-color -detailed-exitcode -out="$PLANDIR/p" > "$PLANDIR/plan.txt" 2>&1
    echo "plan exit code: $? (0 = no changes, 2 = changes, 1 = error)"
    grep -E '^  [#~+-]|^Plan:|^No changes|must be replaced|will be destroyed|^Error' "$PLANDIR/plan.txt" | head -300
    terraform -chdir="$ROOT" show -json "$PLANDIR/p" 2>/dev/null | node "$(dirname "$0")/tf-plan-guard.cjs" - --mode report
  else
    echo "(terraform init failed: no plan)"
  fi
fi

echo; echo "done (read-only)"
