# Residency control: by default the backup module keeps every recovery point in
# the primary Region (in-region vault, governance lock, no DR key/vault/copy). The
# cross-Region copy only exists when the root sets enable_dr_copy (decision D-1),
# and then it targets only the DR vault the module creates in the aliased
# provider's Region (the root decides that Region; see platform variable
# approved_dr_destinations).
#   terraform -chdir=infra/terraform/modules/backup init -backend=false
#   terraform -chdir=infra/terraform/modules/backup test

mock_provider "aws" {
  source = "../../testing/aws"
}

mock_provider "aws" {
  alias  = "dr"
  source = "../../testing/aws"
}

variables {
  name        = "zt-test"
  kms_key_arn = "arn:aws:kms:me-central-1:123456789012:key/11111111-2222-3333-4444-555555555555"
  rds_arn     = "arn:aws:rds:me-central-1:123456789012:db:zt-mock-pg"
}

run "default_is_in_region_only" {
  command = plan

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = length(aws_kms_key.dr) == 0 && length(aws_backup_vault.dr) == 0
    error_message = "No DR key or vault may exist unless enable_dr_copy is set"
  }

  assert {
    condition     = length(one(aws_backup_plan.this.rule).copy_action) == 0
    error_message = "No copy action may exist without enable_dr_copy"
  }

  assert {
    condition     = one(aws_backup_plan.this.rule).target_vault_name == "zt-test-primary"
    error_message = "Recovery points must land in the primary vault"
  }

  # Infra readiness P0-6: RDS jobs that start within ~1 h of the maintenance window (Fri 00:00-01:00 UTC) or the
  # automated-backup window (22:00-23:00 UTC) are skipped or delayed; the old 00:30 UTC start sat inside the first.
  assert {
    condition     = one(aws_backup_plan.this.rule).schedule == "cron(30 3 * * ? *)"
    error_message = "The daily RDS backup must start at 03:30 UTC, clear of the RDS maintenance and backup windows"
  }
}

run "primary_vault_has_a_reversible_governance_lock" {
  command = plan

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = length(aws_backup_vault_lock_configuration.primary) == 1
    error_message = "The primary vault must be locked by default"
  }

  assert {
    condition     = one(aws_backup_vault_lock_configuration.primary).min_retention_days == 7
    error_message = "Minimum retention of the lock must be 7 days"
  }

  assert {
    condition     = one(aws_backup_vault_lock_configuration.primary).changeable_for_days == null
    error_message = "changeable_for_days would turn the lock into irreversible compliance mode"
  }
}

run "backup_role_is_scoped_to_the_env_key" {
  command = plan

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = alltrue([for s in data.aws_iam_policy_document.backup_kms.statement : s.resources == toset([var.kms_key_arn])])
    error_message = "The role's KMS statements must name only the env key"
  }
}

run "dr_key_is_single_region" {
  command = plan

  variables {
    enable_dr_copy = true
  }

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = aws_kms_key.dr[0].multi_region == false
    error_message = "The DR backup key must not be a multi-Region key"
  }

  assert {
    condition     = length(one(aws_backup_plan.this.rule).copy_action) == 1
    error_message = "Exactly one copy action (to the DR vault) is expected"
  }
}

run "lock_can_be_disabled_explicitly" {
  command = plan

  variables {
    vault_lock_enabled = false
  }

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = length(aws_backup_vault_lock_configuration.primary) == 0
    error_message = "vault_lock_enabled=false must remove the lock resource"
  }
}

run "air_gapped_copy_is_in_region_and_off_by_default" {
  command = plan

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = length(aws_backup_logically_air_gapped_vault.isolated) == 0
    error_message = "No air-gapped vault unless enable_air_gapped_copy is set"
  }
}

run "air_gapped_copy_adds_one_copy_action_and_no_dr" {
  command = plan

  variables {
    enable_air_gapped_copy = true
  }

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = length(aws_backup_logically_air_gapped_vault.isolated) == 1 && length(aws_backup_vault.dr) == 0
    error_message = "The isolated vault must exist and no DR vault may be created"
  }

  assert {
    condition     = length(one(aws_backup_plan.this.rule).copy_action) == 1
    error_message = "Exactly one copy action (to the isolated vault) is expected"
  }
}

run "uploads_backup_and_restore_testing_are_opt_in" {
  command = plan

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = length(aws_backup_plan.s3) == 0 && length(aws_backup_restore_testing_plan.rds) == 0
    error_message = "S3 backup and restore testing must be off by default"
  }
}

run "uploads_backup_has_its_own_plan_without_a_copy_rule" {
  command = plan

  variables {
    s3_bucket_arns         = ["arn:aws:s3:::zt-test-uploads"]
    enable_restore_testing = true
  }

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = length(aws_backup_plan.s3) == 1 && length(one(aws_backup_plan.s3[0].rule).copy_action) == 0
    error_message = "The uploads plan must exist and carry no copy action"
  }

  assert {
    condition     = length(aws_backup_restore_testing_plan.rds) == 1 && one(aws_backup_restore_testing_plan.rds[0].recovery_point_selection).algorithm == "LATEST_WITHIN_WINDOW"
    error_message = "The restore-testing plan must restore the latest recovery point"
  }
}

# P1-4 (specs/023): restore-test data checks.
run "restore_validation_is_off_by_default" {
  command = plan

  variables {
    enable_restore_testing = true
  }

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = length(aws_lambda_function.restore_validator) == 0 && length(aws_cloudwatch_event_rule.restore_completed) == 0
    error_message = "Restore validation must be opt-in"
  }
}

run "restore_validation_needs_its_inputs" {
  command = plan

  variables {
    enable_restore_testing    = true
    enable_restore_validation = true
  }

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  expect_failures = [var.enable_restore_validation]
}

run "restore_validation_is_wired_and_scoped" {
  command = plan

  variables {
    enable_restore_testing                = true
    enable_restore_validation             = true
    restore_validator_task_definition_arn = "arn:aws:ecs:me-central-1:123456789012:task-definition/zt-test-restore-validator:3"
    restore_validator_cluster_arn         = "arn:aws:ecs:me-central-1:123456789012:cluster/zt-test"
    restore_validator_execution_role_arn  = "arn:aws:iam::123456789012:role/zt-test-ecs-ops-execution"
    restore_validator_subnet_ids          = ["subnet-a", "subnet-b"]
    restore_validator_security_group_ids  = ["sg-worker"]
    restore_validator_log_group_name      = "/ziyaratech/test/ops"
    restore_validation_alarm_topic_arn    = "arn:aws:sns:me-central-1:123456789012:zt-test-alerts"
  }

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = aws_lambda_function.restore_validator[0].environment[0].variables.EXPECTED_KMS_KEY_ARN == var.kms_key_arn
    error_message = "The validator must require the restored copy to be under the production customer-managed key"
  }

  assert {
    condition     = aws_lambda_function.restore_validator[0].environment[0].variables.PRODUCTION_DB_IDENTIFIER == "zt-mock-pg"
    error_message = "The Lambda must know the production identifier so it can refuse it"
  }

  assert {
    condition     = aws_lambda_function.restore_validator[0].timeout == 900 && aws_lambda_function_event_invoke_config.restore_validator[0].maximum_retry_attempts == 0
    error_message = "One bounded attempt per restore job (a failure throws to page; no retry)"
  }

  assert {
    condition     = jsondecode(aws_cloudwatch_event_rule.restore_completed[0].event_pattern).detail.status == ["COMPLETED"]
    error_message = "Only completed restore jobs are validated"
  }

  assert {
    condition = alltrue([
      for st in data.aws_iam_policy_document.restore_validator[0].statement :
      toset(st.resources) == toset(["arn:aws:iam::123456789012:role/zt-test-ecs-ops-execution"]) if st.sid == "PassOpsExecutionRole"
    ])
    error_message = "The Lambda may pass only the ops execution role"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.restore_validation_failed) == 1
    error_message = "A failed validation must page"
  }
}

run "p3_protect_rds_false_keeps_plan_but_selects_nothing" {
  command = plan

  variables {
    protect_rds = false
  }

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  assert {
    condition     = length(aws_backup_selection.rds) == 0 && aws_backup_plan.this.name == "zt-test-daily-dr"
    error_message = "The plan and vault must remain, with no RDS selection"
  }
}
