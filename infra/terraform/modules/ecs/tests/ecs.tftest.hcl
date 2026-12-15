mock_provider "aws" {
  source = "../../testing/aws"
}

variables {
  name                     = "zt-test"
  environment              = "production"
  region                   = "me-central-1"
  repository_url           = "123456789012.dkr.ecr.me-central-1.amazonaws.com/ziyaratech/backend"
  image_tag                = "abc123"
  app_subnet_ids           = ["subnet-a", "subnet-b"]
  api_security_group_id    = "sg-api"
  worker_security_group_id = "sg-worker"
  target_group_arn         = "arn:aws:elasticloadbalancing:me-central-1:123456789012:targetgroup/zt/abc"
  api = {
    cpu = 1024, memory = 2048, desired_count = 2, min_count = 2, max_count = 6, cpu_target = 60
  }
  worker = {
    cpu = 512, memory = 1024, desired_count = 1, min_count = 1, max_count = 3, cpu_target = 70
  }
  common_environment        = { NODE_ENV = "production" }
  worker_environment        = { WORKER_ROLE = "all" }
  database_url_secret_arn   = "arn:aws:secretsmanager:me-central-1:123456789012:secret:zt/production/database-url-AbCdEf"
  redis_url_secret_arn      = "arn:aws:secretsmanager:me-central-1:123456789012:secret:zt/production/redis-url-AbCdEf"
  app_secret_arn            = "arn:aws:secretsmanager:me-central-1:123456789012:secret:zt/production/app-AbCdEf"
  api_app_secret_keys       = ["JWT_ACCESS_SECRET"]
  worker_app_secret_keys    = ["JWT_ACCESS_SECRET"]
  migrate_app_secret_keys   = []
  kms_key_arn               = "arn:aws:kms:me-central-1:123456789012:key/11111111-2222-3333-4444-555555555555"
  uploads_bucket_arn        = "arn:aws:s3:::zt-test-uploads-123456789012"
  ses_identity_arn          = "arn:aws:ses:me-central-1:123456789012:identity/ziyaratech.com"
  ses_configuration_set_arn = "arn:aws:ses:me-central-1:123456789012:configuration-set/zt-test"
  ses_feedback_queue_arn    = "arn:aws:sqs:me-central-1:123456789012:zt-test-ses-feedback"
  rds_endpoint              = "zt-test-pg.abc.me-central-1.rds.amazonaws.com"
  rds_database_name         = "ziyarati"
  rds_master_username       = "ziyarati_admin"
  rds_master_secret_arn     = "arn:aws:secretsmanager:me-central-1:123456789012:secret:rds!db-mock-AbCdEf"
}

run "secrets_are_injected_never_in_plain_env" {
  command = plan

  assert {
    condition = alltrue([
      for c in ["api", "worker"] : !anytrue([
        for e in jsondecode(c == "api" ? aws_ecs_task_definition.api.container_definitions : aws_ecs_task_definition.worker.container_definitions)[0].environment :
        contains(["DATABASE_URL", "REDIS_URL", "JWT_ACCESS_SECRET"], e.name)
      ])
    ])
    error_message = "Secrets must come from Secrets Manager, never plain environment"
  }

  assert {
    condition = (
      contains([for s in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets : s.valueFrom], var.database_url_secret_arn) &&
      contains([for s in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets : s.valueFrom], "${var.app_secret_arn}:JWT_ACCESS_SECRET::")
    )
    error_message = "API must receive DATABASE_URL and JSON-key app secrets via valueFrom"
  }

  assert {
    condition     = !contains([for s in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].secrets : s.name], "REDIS_URL")
    error_message = "The migrate task needs no Redis credentials"
  }
}

# SIA-10: until the runtime secret is supplied nothing changes; once it is, only the
# migrate task keeps the schema-owner URL.
run "services_keep_the_owner_url_until_the_runtime_secret_is_supplied" {
  command = plan

  assert {
    condition = alltrue([
      for td in [aws_ecs_task_definition.api, aws_ecs_task_definition.worker, aws_ecs_task_definition.migrate] :
      one([for s in jsondecode(td.container_definitions)[0].secrets : s.valueFrom if s.name == "DATABASE_URL"]) == var.database_url_secret_arn
    ])
    error_message = "Without runtime_database_url_secret_arn every task must keep the existing DATABASE_URL secret"
  }
}

run "services_use_the_runtime_role_and_migrate_keeps_the_owner" {
  command = plan

  variables {
    runtime_database_url_secret_arn = "arn:aws:secretsmanager:me-central-1:123456789012:secret:zt/production/database-url-runtime-AbCdEf"
  }

  assert {
    condition = alltrue([
      for td in [aws_ecs_task_definition.api, aws_ecs_task_definition.worker] :
      one([for s in jsondecode(td.container_definitions)[0].secrets : s.valueFrom if s.name == "DATABASE_URL"]) == var.runtime_database_url_secret_arn
    ])
    error_message = "api and worker must read DATABASE_URL from the runtime-role secret"
  }

  assert {
    condition     = one([for s in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].secrets : s.valueFrom if s.name == "DATABASE_URL"]) == var.database_url_secret_arn
    error_message = "The migrate task must keep the schema-owner DATABASE_URL: only it runs DDL"
  }

  assert {
    condition     = contains(flatten([for s in data.aws_iam_policy_document.execution_secrets.statement : s.resources]), var.runtime_database_url_secret_arn)
    error_message = "The execution role must be able to inject the runtime secret"
  }
}

run "tasks_are_private_and_hardened" {
  command = plan

  assert {
    condition = (
      aws_ecs_service.api.network_configuration[0].assign_public_ip == false &&
      aws_ecs_service.worker.network_configuration[0].assign_public_ip == false
    )
    error_message = "Tasks must not get public IPs"
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.api.container_definitions)[0].readonlyRootFilesystem == true
    error_message = "Read-only root filesystem is on when ECS Exec is off"
  }

  assert {
    condition = (
      aws_ecs_service.api.deployment_circuit_breaker[0].enable &&
      aws_ecs_service.api.deployment_circuit_breaker[0].rollback
    )
    error_message = "Circuit breaker with rollback is the automatic bad-deploy recovery"
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].command == ["node", "dist/src/worker.js"]
    error_message = "Worker must run the worker root"
  }
}

run "runtime_iam_has_no_wildcard_actions" {
  command = plan

  assert {
    condition = alltrue(flatten([
      for doc in [data.aws_iam_policy_document.storage_and_email, data.aws_iam_policy_document.worker_version_purge, data.aws_iam_policy_document.worker_feedback, data.aws_iam_policy_document.execution_secrets] : [
        for s in doc.statement : [for a in s.actions : a != "*" && !endswith(a, ":*")]
      ]
    ]))
    error_message = "Task/execution role policies must not grant wildcard actions"
  }
}

run "exec_forces_writable_root" {
  command = plan

  variables {
    enable_execute_command = true
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.api.container_definitions)[0].readonlyRootFilesystem == false
    error_message = "ECS Exec's agent needs a writable root filesystem"
  }
}

# WELL-ARCHITECTED-REVIEW.md REL-02: the worker has no ALB, so without its own
# container health check ECS only notices a process exit, never a wedged loop.
run "worker_has_a_container_health_check" {
  command = plan

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].healthCheck.retries == 3 &&
      jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].healthCheck.startPeriod >= 60
    )
    error_message = "Worker container needs a health check with a generous startPeriod"
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.api.container_definitions)[0].healthCheck == null
    error_message = "The API container health check is opt-in (api_container_health_check); the ALB check covers it by default"
  }
}

# Application logs may hold personal data if scrubbing misses something:
# every group has a finite retention and the env CMK.
run "log_groups_are_retained_and_encrypted" {
  command = plan

  assert {
    condition = alltrue([
      for g in aws_cloudwatch_log_group.this : g.retention_in_days > 0 && g.kms_key_id == var.kms_key_arn
    ])
    error_message = "ECS log groups need a finite retention and the env CMK"
  }

  assert {
    condition     = length(aws_cloudwatch_log_group.this) == 4
    error_message = "api, worker, migrate and ops log groups are expected"
  }
}

# Perf/cost audit P1-1: Container Insights (~$18-20/month) is off by default and opt-in.
run "deployment_alarms_are_off_by_default" {
  command = plan

  assert {
    condition     = length(aws_ecs_service.api.alarms) == 0 && length(aws_ecs_service.worker.alarms) == 0
    error_message = "No deployment alarms unless asked for (P1-3 is opt-in, staging first)"
  }
}

run "deployment_alarms_roll_back_the_api" {
  command = plan

  variables {
    deployment_alarm_names = { api = ["zt-test-critical-api-5xx-rate"] }
  }

  assert {
    condition = (
      one(aws_ecs_service.api.alarms).rollback == true &&
      one(aws_ecs_service.api.alarms).enable == true &&
      contains(one(aws_ecs_service.api.alarms).alarm_names, "zt-test-critical-api-5xx-rate") &&
      length(aws_ecs_service.worker.alarms) == 0
    )
    error_message = "API alarms block must enable rollback; worker stays without one"
  }
}

run "restore_validator_is_off_by_default" {
  command = plan

  assert {
    condition     = length(aws_ecs_task_definition.restore_validator) == 0 && output.restore_validator == null
    error_message = "The restore-validator task is opt-in (P1-4)"
  }
}

run "restore_validator_targets_only_a_restored_copy" {
  command = plan

  variables {
    enable_restore_validator             = true
    restore_validator_max_data_age_hours = 192
  }

  assert {
    condition = (
      one([for e in jsondecode(aws_ecs_task_definition.restore_validator[0].container_definitions)[0].environment : e.value if e.name == "PGHOST"]) == "" &&
      one([for e in jsondecode(aws_ecs_task_definition.restore_validator[0].container_definitions)[0].environment : e.value if e.name == "PRODUCTION_HOST"]) == "zt-test-pg.abc.me-central-1.rds.amazonaws.com" &&
      one([for e in jsondecode(aws_ecs_task_definition.restore_validator[0].container_definitions)[0].environment : e.value if e.name == "MAX_DATA_AGE_HOURS"]) == "192"
    )
    error_message = "PGHOST must be empty (the Lambda sets the restored endpoint) and the production endpoint must be known so the script can refuse it"
  }

  assert {
    condition     = strcontains(jsondecode(aws_ecs_task_definition.restore_validator[0].container_definitions)[0].command[0], "refusing to run against the production endpoint")
    error_message = "The validator script must refuse the production endpoint"
  }

  assert {
    condition = alltrue([for needle in ["bt_index_check(", "verify_heapam(", "heap corruption reported", "data_encryption_keys"] :
    strcontains(jsondecode(aws_ecs_task_definition.restore_validator[0].container_definitions)[0].command[0], needle)])
    error_message = "The validator must verify index and heap integrity of the core tables (amcheck), including the data keys"
  }

  assert {
    condition     = toset([for x in jsondecode(aws_ecs_task_definition.restore_validator[0].container_definitions)[0].secrets : x.valueFrom]) == toset(["arn:aws:secretsmanager:me-central-1:123456789012:secret:rds!db-mock-AbCdEf:password:AWSCURRENT:", "arn:aws:secretsmanager:me-central-1:123456789012:secret:rds!db-mock-AbCdEf:password:AWSPREVIOUS:"])
    error_message = "The validator reads the master password as of the snapshot: current, then previous version"
  }
}

run "container_insights_is_off_by_default_and_opt_in" {
  command = plan

  assert {
    condition     = one([for s in aws_ecs_cluster.this.setting : s.value if s.name == "containerInsights"]) == "disabled"
    error_message = "Container Insights must be disabled unless asked for"
  }
}

run "container_insights_can_be_enabled" {
  command = plan

  variables {
    container_insights = "enabled"
  }

  assert {
    condition     = one([for s in aws_ecs_cluster.this.setting : s.value if s.name == "containerInsights"]) == "enabled"
    error_message = "container_insights = enabled must reach the cluster setting"
  }
}

# RL-03: the request-count policy is opt-in — off unless a target is given.
run "request_count_scaling_is_off_by_default" {
  command = plan

  assert {
    condition     = length(aws_appautoscaling_policy.api_requests) == 0
    error_message = "No request-count policy may exist unless api_requests_per_target_per_min is set"
  }
}

run "request_count_scaling_tracks_alb_requests_when_enabled" {
  command = plan

  variables {
    api_requests_per_target_per_min  = 1200
    alb_request_count_resource_label = "app/zt-test/abc/targetgroup/zt/abc"
  }

  assert {
    condition = (
      aws_appautoscaling_policy.api_requests[0].target_tracking_scaling_policy_configuration[0].predefined_metric_specification[0].predefined_metric_type == "ALBRequestCountPerTarget" &&
      aws_appautoscaling_policy.api_requests[0].target_tracking_scaling_policy_configuration[0].target_value == 1200
    )
    error_message = "Enabled request-count scaling must track ALBRequestCountPerTarget at the given target"
  }
}

# P2-05: permanent version purge belongs to the worker. Default keeps today's behaviour; the flag removes it from the API.
run "version_purge_is_shared_by_default_until_the_rollout_is_verified" {
  command = plan

  assert {
    condition = (
      contains(flatten([for s in data.aws_iam_policy_document.storage_and_email.statement : s.actions]), "s3:DeleteObjectVersion") &&
      contains(flatten([for s in data.aws_iam_policy_document.storage_and_email.statement : s.actions]), "s3:ListBucketVersions")
    )
    error_message = "With restrict_api_version_purge=false the shared runtime policy must still allow the old synchronous purge"
  }
}

run "restricting_api_version_purge_leaves_it_on_the_worker_only" {
  command = plan

  variables {
    restrict_api_version_purge = true
  }

  assert {
    condition = (
      !contains(flatten([for s in data.aws_iam_policy_document.storage_and_email.statement : s.actions]), "s3:DeleteObjectVersion") &&
      !contains(flatten([for s in data.aws_iam_policy_document.storage_and_email.statement : s.actions]), "s3:ListBucketVersions")
    )
    error_message = "The shared policy (attached to the API role) must not grant version purge when restricted"
  }

  assert {
    condition = (
      contains(flatten([for s in data.aws_iam_policy_document.worker_version_purge.statement : s.actions]), "s3:DeleteObjectVersion") &&
      contains(flatten([for s in data.aws_iam_policy_document.worker_version_purge.statement : s.actions]), "s3:ListBucketVersions")
    )
    error_message = "The worker must keep version purge so patient erasure can complete"
  }

  assert {
    condition     = contains(flatten([for s in data.aws_iam_policy_document.storage_and_email.statement : s.actions]), "s3:DeleteObject")
    error_message = "The API must keep plain DeleteObject (delete marker) - only version purge is withdrawn"
  }
}

# P3-02: the stricter probe exists, is opt-in, and is liveness only.
run "worker_health_check_is_any_response_by_default" {
  command = plan

  assert {
    condition     = !strcontains(jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].healthCheck.command[1], "r.ok")
    error_message = "Default must stay tolerant of an image without /healthz (otherwise a Terraform-first apply loops the worker)"
  }
}

run "worker_health_check_can_require_a_real_200" {
  command = plan

  variables {
    worker_health_requires_200 = true
  }

  assert {
    condition     = strcontains(jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].healthCheck.command[1], "r.ok?0:1")
    error_message = "With worker_health_requires_200 the probe must fail on a non-2xx response"
  }

  assert {
    condition     = strcontains(jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].healthCheck.command[1], "/healthz")
    error_message = "The probe must target /healthz, which is unauthenticated liveness"
  }
}

# F-20: only with a key ARN do the task roles get the narrow, context-bound KMS grant.
run "field_encryption_grant_absent_by_default" {
  command = plan

  assert {
    condition     = length(aws_iam_role_policy.api_field_encryption) == 0 && length(aws_iam_role_policy.worker_field_encryption) == 0
    error_message = "No field-encryption grant without a key"
  }
}

run "field_encryption_grant_is_bound_to_the_encryption_context" {
  command = plan

  variables {
    field_encryption_enabled = true
    field_encryption_key_arn = "arn:aws:kms:me-central-1:123456789012:key/99999999-2222-3333-4444-555555555555"
  }

  assert {
    condition     = length(aws_iam_role_policy.api_field_encryption) == 1 && length(aws_iam_role_policy.worker_field_encryption) == 1
    error_message = "Both task roles must get the field-encryption grant"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.field_encryption[0].statement :
      toset(s.actions) == toset(["kms:GenerateDataKey", "kms:Decrypt"]) &&
      alltrue([for c in s.condition : c.variable == "kms:EncryptionContext:purpose" && contains(c.values, "patient-identifiers")])
    ])
    error_message = "The grant must be bound to the purpose encryption context and carry no wildcard action"
  }
}

run "api_container_health_check_is_opt_in" {
  command = plan

  assert {
    condition     = !strcontains(aws_ecs_task_definition.api.container_definitions, "healthCheck\":{")
    error_message = "The API container health check must be absent by default"
  }
}

run "api_container_health_check_uses_the_liveness_path" {
  command = plan

  variables {
    api_container_health_check = true
  }

  assert {
    condition     = strcontains(aws_ecs_task_definition.api.container_definitions, "/api/v1/health") && !strcontains(aws_ecs_task_definition.api.container_definitions, "/readiness")
    error_message = "The API container health check must probe the dependency-free liveness path"
  }
}
