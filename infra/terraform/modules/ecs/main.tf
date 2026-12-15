# ECS on Fargate: one image, three roots (ARCHITECTURE.md §2.2)
#   api     : image default CMD (node dist/src/main.js), behind the ALB
#   worker  : node dist/src/worker.js, no inbound
#   migrate : node dist/src/migrate.js run, one-shot (CI runs it before rollout)
# plus a break-glass `psql` ops task (there is no bastion; RDS is private).
#
# Terraform owns every task-definition field EXCEPT the image in use: services
# ignore task_definition changes and CI deploys by cloning the latest revision
# with a new image (DEPLOYMENT.md §2).

data "aws_caller_identity" "current" {}

locals {
  tags  = merge(var.tags, { Component = "ecs" })
  image = "${var.repository_url}:${var.image_tag}"

  # The data tier is private and there is no writable path the app needs other
  # than /tmp. ECS Exec's agent needs a writable root, so the two are exclusive.
  readonly_root = var.readonly_root_filesystem && !var.enable_execute_command

  to_env = {
    api     = [for k in sort(keys(merge(var.common_environment, var.api_environment))) : { name = k, value = merge(var.common_environment, var.api_environment)[k] }]
    worker  = [for k in sort(keys(merge(var.common_environment, var.worker_environment))) : { name = k, value = merge(var.common_environment, var.worker_environment)[k] }]
    migrate = [for k in sort(keys(var.common_environment)) : { name = k, value = var.common_environment[k] }]
  }

  # SIA-10: the long-running services connect as the non-owner runtime role once its
  # secret is supplied; until then (null) they keep the owner URL, unchanged. The
  # migrate task always keeps the owner URL: only it runs schema changes.
  service_database_url_secret_arn = coalesce(var.runtime_database_url_secret_arn, var.database_url_secret_arn)

  base_secrets = [
    { name = "DATABASE_URL", valueFrom = local.service_database_url_secret_arn },
    { name = "REDIS_URL", valueFrom = var.redis_url_secret_arn },
  ]

  api_secrets    = concat(local.base_secrets, [for k in var.api_app_secret_keys : { name = k, valueFrom = "${var.app_secret_arn}:${k}::" }])
  worker_secrets = concat(local.base_secrets, [for k in var.worker_app_secret_keys : { name = k, valueFrom = "${var.app_secret_arn}:${k}::" }])
  # migrate.ts reads only DATABASE_URL (+ NODE_ENV / DB_SSL_CA); no Redis.
  migrate_secrets = concat(
    [{ name = "DATABASE_URL", valueFrom = var.database_url_secret_arn }],
    [for k in var.migrate_app_secret_keys : { name = k, valueFrom = "${var.app_secret_arn}:${k}::" }],
  )

  log_options = {
    for role in ["api", "worker", "migrate", "ops"] : role => {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.this[role].name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = role
        # Logging back-pressure must never stall the event loop.
        "mode"            = "non-blocking"
        "max-buffer-size" = "25m"
      }
    }
  }

  tmp_mount = local.readonly_root ? [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }] : []
}

resource "aws_ecs_cluster" "this" {
  name = var.name

  setting {
    name  = "containerInsights"
    value = var.container_insights
  }

  configuration {
    execute_command_configuration {
      kms_key_id = var.kms_key_arn
      logging    = "OVERRIDE"
      log_configuration {
        cloud_watch_encryption_enabled = true
        cloud_watch_log_group_name     = aws_cloudwatch_log_group.this["ops"].name
      }
    }
  }

  tags = local.tags
}

resource "aws_ecs_cluster_capacity_providers" "this" {
  cluster_name       = aws_ecs_cluster.this.name
  capacity_providers = ["FARGATE"]

  default_capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }
}

resource "aws_cloudwatch_log_group" "this" {
  for_each          = toset(["api", "worker", "migrate", "ops"])
  name              = "/ziyaratech/${var.environment}/${each.key}"
  retention_in_days = var.log_retention_days
  kms_key_id        = var.kms_key_arn
  tags              = local.tags
}

# Container Insights creates this itself with "never expire" — own it.
resource "aws_cloudwatch_log_group" "container_insights" {
  name              = "/aws/ecs/containerinsights/${var.name}/performance"
  retention_in_days = 7
  kms_key_id        = var.kms_key_arn
  tags              = local.tags
}

# ── Task definitions ─────────────────────────────────────────────────────────
resource "aws_ecs_task_definition" "api" {
  family                   = "${var.name}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.api.cpu
  memory                   = var.api.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.api.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  dynamic "volume" {
    for_each = local.readonly_root ? [1] : []
    content {
      name = "tmp"
    }
  }

  container_definitions = jsonencode([{
    name             = "api"
    image            = local.image
    essential        = true
    portMappings     = [{ containerPort = var.container_port, protocol = "tcp", name = "http" }]
    environment      = local.to_env.api
    secrets          = local.api_secrets
    logConfiguration = local.log_options.api
    stopTimeout      = 60
    # T-305 (audit F-23): ECS ignores the Dockerfile HEALTHCHECK, so without this a wedged process that still
    # holds its port is only noticed by the ALB. /api/v1/health is the raw liveness handler in main.ts (no DB,
    # no Redis), so a dependency blip cannot restart every task. Opt-in: flip after reviewing the plan.
    healthCheck = var.api_container_health_check ? {
      command     = ["CMD-SHELL", "node -e \"fetch('http://127.0.0.1:'+(process.env.PORT||${var.container_port})+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
      interval    = 30
      timeout     = 10
      retries     = 3
      startPeriod = 90
    } : null
    readonlyRootFilesystem = local.readonly_root
    mountPoints            = local.tmp_mount
    linuxParameters        = { initProcessEnabled = var.enable_execute_command }
  }])

  tags = local.tags
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${var.name}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.worker.cpu
  memory                   = var.worker.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.worker.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  dynamic "volume" {
    for_each = local.readonly_root ? [1] : []
    content {
      name = "tmp"
    }
  }

  container_definitions = jsonencode([{
    name             = "worker"
    image            = local.image
    essential        = true
    command          = ["node", "dist/src/worker.js"]
    environment      = local.to_env.worker
    secrets          = local.worker_secrets
    logConfiguration = local.log_options.worker
    stopTimeout      = 90 # BullMQ drain of in-flight jobs
    # The worker has no ALB, so without this ECS only notices a process EXIT. The
    # listener (worker.ts, :WORKER_METRICS_PORT, default 9091) is the probe target.
    # Default (worker_health_requires_200 = false): ANY HTTP response (even 401/404) proves the event loop is
    # alive - the only check that is safe against an OLDER image that has no /healthz route.
    # P3-02: with worker_health_requires_200 = true the check needs a real 200 from /healthz (liveness only,
    # no DB/Redis test, so a dependency blip cannot restart every worker). Turn it on only AFTER the image
    # containing the /healthz route is the one running, otherwise the old image answers 404 and the task is
    # replaced in a loop (deploy first, then apply this).
    healthCheck = {
      command     = ["CMD-SHELL", var.worker_health_requires_200 ? "node -e \"fetch('http://127.0.0.1:'+(process.env.WORKER_METRICS_PORT||9091)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"" : "node -e \"fetch('http://127.0.0.1:'+(process.env.WORKER_METRICS_PORT||9091)+'/healthz').then(()=>process.exit(0)).catch(()=>process.exit(1))\""]
      interval    = 30
      timeout     = 10
      retries     = 3
      startPeriod = 90
    }
    readonlyRootFilesystem = local.readonly_root
    mountPoints            = local.tmp_mount
    linuxParameters        = { initProcessEnabled = var.enable_execute_command }
  }])

  tags = local.tags
}

resource "aws_ecs_task_definition" "migrate" {
  family                   = "${var.name}-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.migrate.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([{
    name             = "migrate"
    image            = local.image
    essential        = true
    command          = ["node", "dist/src/migrate.js", "run"]
    environment      = local.to_env.migrate
    secrets          = local.migrate_secrets
    logConfiguration = local.log_options.migrate
  }])

  tags = local.tags
}

# Break-glass SQL (DB bootstrap, restores). Official Postgres image via the
# ECR Public mirror; TLS required (no CA file in that image — traffic stays in
# the VPC between private subnets). Run with `aws ecs run-task --overrides`.
resource "aws_ecs_task_definition" "psql" {
  family                   = "${var.name}-psql"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.ops_execution.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name      = "psql"
    image     = var.psql_image
    essential = true
    command   = ["psql", "-c", "select version()"]
    environment = [
      { name = "PGHOST", value = var.rds_endpoint },
      { name = "PGDATABASE", value = var.rds_database_name },
      { name = "PGUSER", value = var.rds_master_username },
      { name = "PGSSLMODE", value = "require" },
    ]
    secrets          = [{ name = "PGPASSWORD", valueFrom = "${var.rds_master_secret_arn}:password::" }]
    logConfiguration = local.log_options.ops
  }])

  tags = local.tags
}

# P1-4 (specs/023): data checks on the instance AWS Backup restore testing creates each month. The
# backup module's validator Lambda runs this task with PGHOST set to the RESTORED instance and reports
# the exit code to AWS Backup (PutRestoreValidationResult). Read-only queries, except CREATE EXTENSION
# amcheck on the THROWAWAY copy (the integrity check needs it); it refuses the production endpoint. Uses the master password as of the snapshot: RDS rotates the managed secret
# every 7 days, so the previous version is tried when the current one is newer than the snapshot.
locals {
  restore_validator_script = <<-SH
    set -u
    fail() { echo "RESTORE-VALIDATION FAILED: $*"; exit 1; }
    [ -n "$PGHOST" ] || fail "PGHOST is empty (the validator Lambda passes the restored endpoint)"
    [ "$PGHOST" != "$PRODUCTION_HOST" ] || fail "refusing to run against the production endpoint"
    export PGCONNECT_TIMEOUT=15
    if PGPASSWORD="$PGPASSWORD_CURRENT" psql -Atc 'select 1' >/dev/null 2>&1; then
      export PGPASSWORD="$PGPASSWORD_CURRENT"
    elif PGPASSWORD="$PGPASSWORD_PREVIOUS" psql -Atc 'select 1' >/dev/null 2>&1; then
      export PGPASSWORD="$PGPASSWORD_PREVIOUS"
    else
      fail "cannot log in with the current or previous master password"
    fi
    unset PGPASSWORD_CURRENT PGPASSWORD_PREVIOUS
    q() { psql -v ON_ERROR_STOP=1 -Atc "$1"; }
    n=$(q 'select count(*) from migrations') || fail "cannot read the migrations table"
    echo "migrations applied: $n"
    [ "$n" -gt 0 ] || fail "migrations table is empty"
    m=$(q 'select name from migrations order by "timestamp" desc limit 1') || fail "cannot read the latest migration"
    echo "latest migration: $m"
    for t in tenants users patients appointments; do
      c=$(q "select count(*) from $t") || fail "cannot read table $t"
      echo "rows in $t: $c"
      [ "$c" -gt 0 ] || fail "table $t is empty"
    done
    if [ "$REQUIRE_DATA_KEYS" = "1" ]; then
      k=$(q 'select count(*) from data_encryption_keys') || fail "cannot read data_encryption_keys"
      echo "data encryption keys: $k"
      [ "$k" -gt 0 ] || fail "no data_encryption_keys rows (patient identifiers could not be decrypted)"
    fi
    if [ "$MAX_DATA_AGE_HOURS" -gt 0 ]; then
      age=$(q "select coalesce(floor(extract(epoch from now() - greatest((select max(created_at) from appointments), (select max(created_at) from users))) / 3600)::int, 999999)") || fail "cannot compute data age"
      echo "hours since the newest appointment/user row: $age"
      [ "$age" -le "$MAX_DATA_AGE_HOURS" ] || fail "newest data is $age h old (limit $MAX_DATA_AGE_HOURS h): stale recovery point"
    fi
    # Physical integrity (readiness finalization 2026-12-15): B-tree structure of every valid index and
    # every heap page of the core tables. Only on the throwaway restored copy, which AWS Backup deletes.
    q 'create extension if not exists amcheck' >/dev/null || fail "cannot enable amcheck on the restored copy"
    core="tenants users patients appointments migrations"
    [ "$REQUIRE_DATA_KEYS" = "1" ] && core="$core data_encryption_keys"
    for t in $core; do
      ix=$(q "select count(*) from (select bt_index_check(i.indexrelid) from pg_index i join pg_class c on c.oid = i.indexrelid join pg_am a on a.oid = c.relam where i.indrelid = '$t'::regclass and a.amname = 'btree' and i.indisvalid and i.indisready) s") || fail "B-tree index corruption (or check error) on table $t"
      hp=$(q "select count(*) from verify_heapam('$t'::regclass)") || fail "heap check could not run on table $t"
      echo "integrity $t: $ix index(es) verified, $hp heap problem(s)"
      [ "$hp" -eq 0 ] || fail "heap corruption reported in table $t"
    done
    bad=$(q 'select count(*) from pg_index where not indisvalid') || bad="unknown"
    echo "invalid indexes (reported, not failed): $bad"
    echo "RESTORE-VALIDATION PASSED"
  SH
}

resource "aws_ecs_task_definition" "restore_validator" {
  count                    = var.enable_restore_validator ? 1 : 0
  family                   = "${var.name}-restore-validator"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.ops_execution.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name       = "validator"
    image      = var.psql_image
    essential  = true
    entryPoint = ["sh", "-c"]
    command    = [local.restore_validator_script]
    environment = [
      { name = "PGHOST", value = "" },
      { name = "PRODUCTION_HOST", value = var.rds_endpoint },
      { name = "PGDATABASE", value = var.rds_database_name },
      { name = "PGUSER", value = var.rds_master_username },
      { name = "PGSSLMODE", value = "require" },
      { name = "REQUIRE_DATA_KEYS", value = var.field_encryption_enabled ? "1" : "0" },
      { name = "MAX_DATA_AGE_HOURS", value = tostring(var.restore_validator_max_data_age_hours) },
    ]
    secrets = [
      { name = "PGPASSWORD_CURRENT", valueFrom = "${var.rds_master_secret_arn}:password:AWSCURRENT:" },
      { name = "PGPASSWORD_PREVIOUS", valueFrom = "${var.rds_master_secret_arn}:password:AWSPREVIOUS:" },
    ]
    logConfiguration = local.log_options.ops
  }])

  tags = local.tags
}

# ── Services ─────────────────────────────────────────────────────────────────
resource "aws_ecs_service" "api" {
  name                               = "${var.name}-api"
  cluster                            = aws_ecs_cluster.this.id
  task_definition                    = aws_ecs_task_definition.api.arn
  desired_count                      = var.api.desired_count
  platform_version                   = "LATEST"
  enable_execute_command             = var.enable_execute_command
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"
  health_check_grace_period_seconds  = 120
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  availability_zone_rebalancing      = "ENABLED"

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  dynamic "alarms" {
    for_each = length(var.deployment_alarm_names.api) > 0 ? [1] : []
    content {
      alarm_names = var.deployment_alarm_names.api
      enable      = true
      rollback    = true
    }
  }

  network_configuration {
    subnets          = var.app_subnet_ids
    security_groups  = [var.api_security_group_id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = var.target_group_arn
    container_name   = "api"
    container_port   = var.container_port
  }

  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }

  tags       = local.tags
  depends_on = [aws_ecs_cluster_capacity_providers.this]
}

resource "aws_ecs_service" "worker" {
  name                               = "${var.name}-worker"
  cluster                            = aws_ecs_cluster.this.id
  task_definition                    = aws_ecs_task_definition.worker.arn
  desired_count                      = var.worker.desired_count
  platform_version                   = "LATEST"
  enable_execute_command             = var.enable_execute_command
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  availability_zone_rebalancing      = "ENABLED"

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  dynamic "alarms" {
    for_each = length(var.deployment_alarm_names.worker) > 0 ? [1] : []
    content {
      alarm_names = var.deployment_alarm_names.worker
      enable      = true
      rollback    = true
    }
  }

  network_configuration {
    subnets          = var.app_subnet_ids
    security_groups  = [var.worker_security_group_id]
    assign_public_ip = false
  }

  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }

  tags       = local.tags
  depends_on = [aws_ecs_cluster_capacity_providers.this]
}

# ── Autoscaling ──────────────────────────────────────────────────────────────
# CPU is the measured bottleneck for the API (k6: one core saturates at
# ~100 it/s). 60% leaves headroom for event-loop latency. Worker queue-depth
# scaling needs the Phase 2 metrics sidecar (SCALING-ROADMAP U4).
resource "aws_appautoscaling_target" "this" {
  for_each = {
    api    = { service = aws_ecs_service.api.name, min = var.api.min_count, max = var.api.max_count }
    worker = { service = aws_ecs_service.worker.name, min = var.worker.min_count, max = var.worker.max_count }
  }
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.this.name}/${each.value.service}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = each.value.min
  max_capacity       = each.value.max
}

resource "aws_appautoscaling_policy" "cpu" {
  for_each = {
    api    = var.api.cpu_target
    worker = var.worker.cpu_target
  }
  name               = "${var.name}-${each.key}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.this[each.key].service_namespace
  resource_id        = aws_appautoscaling_target.this[each.key].resource_id
  scalable_dimension = aws_appautoscaling_target.this[each.key].scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value       = each.value
    scale_out_cooldown = 60
    scale_in_cooldown  = 300

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

# RL-03: optional second policy on requests per target; whichever policy
# asks for more tasks wins (AWS evaluates target-tracking policies
# independently). OFF by default: 14 days of production data (to 2026-10-22)
# show the busiest windows (~430 req/min/task, mostly scanner 404s) at 1.6 %
# CPU, so a request target would scale on cheap floods and add cost without
# protecting anything; CPU tracking already covers the expensive routes.
# max_count still caps either policy.
resource "aws_appautoscaling_policy" "api_requests" {
  count              = var.api_requests_per_target_per_min == null ? 0 : 1
  name               = "${var.name}-api-requests"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.this["api"].service_namespace
  resource_id        = aws_appautoscaling_target.this["api"].resource_id
  scalable_dimension = aws_appautoscaling_target.this["api"].scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value       = var.api_requests_per_target_per_min
    scale_out_cooldown = 60
    scale_in_cooldown  = 300

    predefined_metric_specification {
      predefined_metric_type = "ALBRequestCountPerTarget"
      resource_label         = var.alb_request_count_resource_label
    }
  }

  lifecycle {
    precondition {
      condition     = var.alb_request_count_resource_label != null
      error_message = "alb_request_count_resource_label is required when api_requests_per_target_per_min is set."
    }
  }
}
