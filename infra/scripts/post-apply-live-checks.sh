#!/usr/bin/env bash
# Read-only live checks that reproduce the 2026-11-11 audit's AWS findings (R4-3).
# Calls only Describe/List/Get APIs and prints names, dates and flags - never secret values.
# Usage: AWS_REGION=eu-central-1 bash infra/scripts/post-apply-live-checks.sh
set -uo pipefail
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

echo; echo "done (read-only)"
