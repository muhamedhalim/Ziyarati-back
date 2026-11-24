#!/usr/bin/env bash
# Read-only live checks that reproduce the 2026-11-11 audit's AWS findings (R4-3).
# Calls only Describe/List/Get APIs (plus IAM policy simulation and one anonymous HTTPS GET to the raw ALB
# hostname) and prints names, dates and flags - never secret values. infra/scripts/tests/post-apply-live-checks.test.sh
# fails if a mutating AWS call is ever added.
# Usage: AWS_REGION=eu-central-1 bash infra/scripts/post-apply-live-checks.sh
set -uo pipefail
# Git Bash (MSYS) rewrites leading-slash arguments such as /aws/ecs/... into Windows paths; keep them literal.
export MSYS_NO_PATHCONV=1
R="${AWS_REGION:-eu-central-1}"
ENVN="${ENVIRONMENT:-production}"
say() { printf '\n== %s\n' "$1"; }
run() { "$@" 2>&1 || echo "(call failed: $1 $2 $3)"; }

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

echo; echo "done (read-only)"
