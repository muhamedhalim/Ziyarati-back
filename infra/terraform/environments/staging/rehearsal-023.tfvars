# specs/023 staging rehearsal overlay. NOT loaded automatically (only terraform.tfvars / *.auto.tfvars are).
# Use only in an owner-approved staging session, after `staging-power.sh start`:
#   terraform plan -var-file=terraform.tfvars -var-file=rehearsal-023.tfvars -out=rehearsal.plan
#   (review: only alarms / ECS service deployment_configuration / backup+lambda resources may change)
# Procedure, expected results and clean-up: infra/runbooks/staging-rehearsals-023.md.
# A plain apply WITHOUT this file afterwards turns every switch back off.

# ── R1 step 1: create the two deployment-protection alarms, attach nothing ──────────────────────────
create_ecs_deployment_alarms = true

# ── R1 step 2 (second apply, after step 1 is applied): attach them to the API service ──────────────
# enable_ecs_deployment_alarms = true

# ── R2: restore validation (needs a recovery point in the staging vault first; see the runbook) ──────
# enable_aws_backup_plan          = true
# enable_backup_restore_testing   = true
# enable_restore_validation       = true
# backup_restore_testing_schedule = "cron(15 10 14 12 ? 2026)" # one-off: set to ~1 h after the apply, UTC
# restore_validation_max_data_age_hours = 0

# ── R4: RDS Multi-AZ conversion + forced failover (in place, same endpoint; see the runbook) ──────────
# The whole object must be repeated (Terraform replaces object variables, it does not merge them).
# db = {
#   engine_major_version     = "17"
#   instance_class           = "db.t4g.micro"
#   multi_az                 = true
#   max_connections          = 80
#   allocated_storage_gb     = 20
#   max_allocated_storage_gb = 50
#   backup_retention_days    = 7
#   apply_immediately        = true
# }

# ── R5: Valkey failover (needs a replica: one node has nothing to fail over to) ─────────────────────────
# redis = {
#   node_type               = "cache.t4g.micro"
#   num_cache_clusters      = 2
#   snapshot_retention_days = 1
# }
