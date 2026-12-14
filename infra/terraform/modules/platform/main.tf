# ZiyaraTech platform composition: one environment = one call of this module.
# Environment roots (environments/<env>) only choose sizes and names; every
# architectural decision lives here or in the component modules.

locals {
  name       = "zt-${var.environment}"
  api_domain = "${var.api_subdomain}.${var.domain}"
  tags       = var.tags

  # P1-4: restore validation needs the backup module and its restore testing plan.
  restore_validation = var.enable_restore_validation && var.enable_backup_restore_testing && var.db.backup_enabled

  # P1-3: the names come from modules/monitoring (deployment_alarm_names), which fails the PLAN if it would name an
  # alarm it does not create. create_ecs_deployment_alarms builds the alarms without attaching them (staging
  # rehearsal step 1), so a first apply never points ECS at an alarm that does not exist yet.
  ecs_deployment_alarm_names = {
    api = var.enable_ecs_deployment_alarms ? module.monitoring.deployment_alarm_names : []
  }

  # ── Fixed runtime contract (DEPLOYMENT.md §4). tfvars cannot override these:
  #    they encode decisions (TLS CA, IaC-verified Redis policy, S3/SES
  #    providers, logging posture) rather than tuning.
  # P4-04c: where ecs-deploy.sh records the last tag that passed verification + smoke (opt-in).
  last_good_sha_parameter_name = "/ziyaratech/${var.environment}/last-good-sha"

  fixed_common_env = {
    NODE_ENV                             = "production"
    PORT                                 = tostring(var.container_port)
    NO_COLOR                             = "1"             # plain-text CloudWatch lines (F-8)
    APP_ENV                              = var.environment # `env` on every log line (staging also runs NODE_ENV=production)
    AWS_REGION                           = var.aws_region
    DB_SSL_CA                            = "/app/certs/rds-global-bundle.pem"
    DB_MAX_CONNECTIONS                   = tostring(var.db.max_connections)
    API_DB_POOL_MAX                      = tostring(var.api_db_pool_max)
    WORKER_DB_POOL_MAX                   = tostring(var.worker_db_pool_max)
    REDIS_MEMORY_CONFIG_VERIFIED_VIA_IAC = "true" # noeviction set in the parameter group
    TYPEORM_SYNCHRONIZE                  = "false"
    TYPEORM_LOGGING                      = "false"
    SEED_ON_STARTUP                      = "false"
    STORAGE_PROVIDER                     = "s3"
    S3_BUCKET                            = module.s3_uploads.bucket_name
    UPLOAD_MAX_BYTES                     = "10485760" # explicit: the frontend validator and the 10 MiB proxy body limit assume exactly this
    SES_CONFIGURATION_SET                = module.ses.configuration_set_name
    FRONTEND_ORIGIN                      = join(",", var.frontend_origins)
    APP_URL                              = var.app_url
    API_BASE_URL                         = "https://${local.api_domain}"
    COOKIE_SAMESITE                      = "lax"
    # SEC-02: trust exactly one reverse proxy (the ALB, xff mode pinned to
    # "append") so req.ip is the ALB's real peer, not the ALB itself.
    TRUST_PROXY_HOPS = "1"
  }

  # Emitted only when set: the API's Joi schema rejects an EMPTY string for a
  # hostname variable, so "" must mean "absent", not an empty env value.
  cookie_scope_env = merge(
    var.cookie_domain != "" ? { COOKIE_DOMAIN = var.cookie_domain } : {},
    var.csrf_cookie_domain != "" ? { CSRF_COOKIE_DOMAIN = var.csrf_cookie_domain } : {},
  )

  common_env = merge(var.app_environment, local.fixed_common_env, local.cookie_scope_env)

  api_env = {
    API_CLUSTER_WORKERS = "1" # scale with tasks, not in-task cluster (ARCHITECTURE §2.2)
  }

  worker_env = {
    WORKER_ROLE            = var.worker_role
    SES_FEEDBACK_QUEUE_URL = module.ses.feedback_queue_url
  }

  # ── Postgres connection budget (ARCHITECTURE.md §4) ──────────────────────
  # ECS may run 2× desired during a rolling deploy. Per task: API = pool +
  # readiness client + migration-lock client; worker = pool + migration lock.
  db_connection_budget = (
    var.api.max_count * 2 * (var.api_db_pool_max + 2) +
    var.worker.max_count * 2 * (var.worker_db_pool_max + 1) +
    10
  )
  db_connection_ceiling = floor(var.db.max_connections * 0.8)
}

# Fails `terraform plan` — autoscaling limits or pool sizes can never be
# raised past what Postgres accepts without this being re-examined.
resource "terraform_data" "db_connection_budget" {
  input = {
    budget  = local.db_connection_budget
    ceiling = local.db_connection_ceiling
  }

  lifecycle {
    precondition {
      condition     = local.db_connection_budget <= local.db_connection_ceiling
      error_message = "Postgres connection budget exceeded: worst case ${local.db_connection_budget} connections (api_max ${var.api.max_count}×2×(${var.api_db_pool_max}+2) + worker_max ${var.worker.max_count}×2×(${var.worker_db_pool_max}+1) + 10) > 80% of max_connections ${var.db.max_connections} (${local.db_connection_ceiling}). Lower max counts/pool sizes, or raise db.max_connections with a larger instance class. See ARCHITECTURE.md §4."
    }
  }
}

module "kms" {
  source                  = "../kms"
  name                    = local.name
  region                  = var.aws_region
  deletion_window_in_days = var.kms_deletion_window_days
  tags                    = local.tags

  enable_field_encryption_key = var.enable_field_encryption_key
}

module "network" {
  source                       = "../network"
  name                         = local.name
  region                       = var.aws_region
  vpc_cidr                     = var.vpc_cidr
  availability_zone_ids        = var.availability_zone_ids
  nat_gateway_count            = var.nat_gateway_count
  nat_route_mode               = var.nat_route_mode
  api_container_port           = var.container_port
  allow_worker_egress_any_port = var.allow_worker_egress_any_port
  enable_interface_endpoints   = var.enable_interface_endpoints
  tags                         = local.tags

  # SIA-14
  enable_data_subnet_nacl        = var.enable_data_subnet_nacl
  enable_data_subnet_accept_logs = var.enable_data_subnet_nacl
  enable_dns_firewall            = var.enable_dns_firewall
  dns_firewall_action            = var.dns_firewall_action
}

module "db_access" {
  count                   = var.enable_db_access ? 1 : 0
  source                  = "../db-access"
  name                    = local.name
  vpc_id                  = module.network.vpc_id
  subnet_id               = module.network.app_subnet_ids[0]
  rds_security_group_id   = module.network.security_group_ids.rds
  kms_key_arn             = module.kms.key_arn
  secret_prefix           = "zt/${var.environment}"
  operator_principal_arns = var.db_access_operator_arns
  tags                    = local.tags
}

module "ecr" {
  source          = "../ecr"
  repository_name = var.ecr_repository_name
  kms_key_arn     = module.kms.key_arn
  tags            = local.tags
}

module "alb" {
  source                = "../alb"
  name                  = local.name
  api_domain            = local.api_domain
  vpc_id                = module.network.vpc_id
  public_subnet_ids     = module.network.public_subnet_ids
  alb_security_group_id = module.network.security_group_ids.alb
  container_port        = var.container_port
  deletion_protection   = var.deletion_protection
  tags                  = local.tags

  access_log_retention_days = var.alb_access_log_retention_days
}

module "waf" {
  source                        = "../waf"
  name                          = local.name
  alb_arn                       = module.alb.alb_arn
  mode                          = var.waf_mode
  rate_rules_block              = var.waf_rate_rules_block
  rate_rules_block_only         = var.waf_rate_rules_block_only
  edge_proxy_token              = var.edge_proxy_token
  rate_limit_auth_per_5min      = var.waf_rate_limits.auth
  rate_limit_public_per_5min    = var.waf_rate_limits.public
  rate_limit_socketio_per_5min  = var.waf_rate_limits.socketio
  rate_limit_global_per_5min    = var.waf_rate_limits.global
  rate_limit_source_ip_per_5min = var.waf_rate_limits.source_ip
  kms_key_arn                   = module.kms.key_arn
  log_retention_days            = var.log_retention_days
  tags                          = local.tags

  # SIA-13
  extended_rule_groups       = var.waf_extended_rule_groups
  extended_rule_groups_block = var.waf_extended_rule_groups_block
  bot_control                = var.waf_bot_control
  anonymous_ip_block         = var.waf_anonymous_ip_block
  alarm_topic_arn            = module.monitoring.alerts_topic_arn
  enable_alarms              = true
}

module "rds" {
  source                   = "../rds"
  name                     = local.name
  data_subnet_ids          = module.network.data_subnet_ids
  security_group_id        = module.network.security_group_ids.rds
  kms_key_arn              = module.kms.key_arn
  engine_major_version     = var.db.engine_major_version
  instance_class           = var.db.instance_class
  multi_az                 = var.db.multi_az
  max_connections          = var.db.max_connections
  allocated_storage_gb     = var.db.allocated_storage_gb
  max_allocated_storage_gb = var.db.max_allocated_storage_gb
  backup_retention_days    = var.db.backup_enabled ? var.db.backup_retention_days : 0
  apply_immediately        = var.db.apply_immediately
  deletion_protection      = var.deletion_protection
  log_retention_days       = var.log_retention_days
  tags                     = local.tags

  depends_on = [terraform_data.db_connection_budget]
}

module "elasticache" {
  source                  = "../elasticache"
  name                    = local.name
  data_subnet_ids         = module.network.data_subnet_ids
  security_group_id       = module.network.security_group_ids.redis
  kms_key_arn             = module.kms.key_arn
  node_type               = var.redis.node_type
  num_cache_clusters      = var.redis.num_cache_clusters
  snapshot_retention_days = var.redis.snapshot_retention_days
  log_retention_days      = var.log_retention_days
  notification_topic_arn  = module.monitoring.infra_events_topic_arn
  tags                    = local.tags
}

module "s3_uploads" {
  source               = "../s3-uploads"
  name                 = local.name
  kms_key_arn          = module.kms.key_arn
  cors_allowed_origins = var.uploads_cors_allowed_origins
  enable_malware_scan  = var.enable_malware_scan
  tags                 = local.tags
}

module "ses" {
  source       = "../ses"
  name         = local.name
  region       = var.aws_region
  domain       = var.email_domain
  dmarc_rua    = var.dmarc_rua
  dmarc_policy = var.dmarc_policy
  dmarc_pct    = var.dmarc_pct
  tls_policy   = var.ses_tls_policy
  kms_key_arn  = module.kms.key_arn
  tags         = local.tags
}

module "secrets" {
  source                  = "../secrets"
  secret_prefix           = "zt/${var.environment}"
  kms_key_arn             = module.kms.key_arn
  redis_url               = module.elasticache.redis_url
  recovery_window_in_days = var.secret_recovery_window_days
  tags                    = local.tags
}

module "ecs" {
  source                               = "../ecs"
  enable_restore_validator             = local.restore_validation
  restore_validator_max_data_age_hours = var.restore_validation_max_data_age_hours
  deployment_alarm_names               = local.ecs_deployment_alarm_names
  restrict_api_version_purge           = var.restrict_api_version_purge
  worker_health_requires_200           = var.worker_health_requires_200
  api_container_health_check           = var.api_container_health_check
  name                                 = local.name
  environment                          = var.environment
  region                               = var.aws_region
  repository_url                       = module.ecr.repository_url
  image_tag                            = var.image_tag
  cpu_architecture                     = var.cpu_architecture
  container_port                       = var.container_port
  app_subnet_ids                       = module.network.app_subnet_ids
  api_security_group_id                = module.network.security_group_ids.api
  worker_security_group_id             = module.network.security_group_ids.worker
  target_group_arn                     = module.alb.target_group_arn
  # RL-03: scale the API on ALB requests per target as well as CPU.
  alb_request_count_resource_label = "${module.alb.alb_arn_suffix}/${module.alb.target_group_arn_suffix}"
  api_requests_per_target_per_min  = var.api_requests_per_target_per_min
  api                              = var.api
  worker                           = var.worker

  common_environment = local.common_env
  api_environment    = local.api_env
  worker_environment = local.worker_env

  database_url_secret_arn = module.secrets.database_url_arn
  # SIA-10: switch api + worker to the runtime role only after its secret holds a value.
  runtime_database_url_secret_arn = var.db_runtime_role_enabled ? module.secrets.database_url_runtime_arn : null
  redis_url_secret_arn            = module.secrets.redis_url_arn
  app_secret_arn                  = module.secrets.app_arn
  api_app_secret_keys             = var.api_app_secret_keys
  worker_app_secret_keys          = var.worker_app_secret_keys
  migrate_app_secret_keys         = var.migrate_app_secret_keys

  kms_key_arn               = module.kms.key_arn
  field_encryption_enabled  = var.enable_field_encryption_key
  field_encryption_key_arn  = module.kms.field_key_arn
  uploads_bucket_arn        = module.s3_uploads.bucket_arn
  ses_identity_arn          = module.ses.identity_arn
  ses_configuration_set_arn = module.ses.configuration_set_arn
  ses_feedback_queue_arn    = module.ses.feedback_queue_arn

  rds_endpoint          = module.rds.endpoint
  rds_database_name     = module.rds.database_name
  rds_master_username   = "ziyarati_admin"
  rds_master_secret_arn = module.rds.master_user_secret_arn

  enable_execute_command   = var.enable_execute_command
  readonly_root_filesystem = var.readonly_root_filesystem
  log_retention_days       = var.log_retention_days
  tags                     = local.tags
}

module "monitoring" {
  source = "../monitoring"
  providers = {
    aws = aws
  }

  name                            = local.name
  environment                     = var.environment
  region                          = var.aws_region
  alert_emails                    = var.alert_emails
  kms_key_arn                     = module.kms.key_arn
  alb_arn_suffix                  = module.alb.alb_arn_suffix
  target_group_arn_suffix         = module.alb.target_group_arn_suffix
  cluster_name                    = module.ecs.cluster_name
  api_service_name                = module.ecs.api_service_name
  worker_service_name             = module.ecs.worker_service_name
  api_min_count                   = var.api.min_count
  api_log_group_name              = module.ecs.log_group_names.api
  worker_log_group_name           = module.ecs.log_group_names.worker
  rds_identifier                  = module.rds.identifier
  rds_max_connections             = var.db.max_connections
  rds_allocated_storage_gb        = var.db.allocated_storage_gb
  redis_replication_group_id      = module.elasticache.replication_group_id
  redis_num_cache_clusters        = var.redis.num_cache_clusters
  ses_feedback_dlq_name           = module.ses.feedback_dlq_name
  ses_feedback_queue_name         = module.ses.feedback_queue_name
  enable_ses_queue_alarm          = true
  certificate_arn                 = module.alb.certificate_arn
  enable_acm_alarm                = true
  enable_provider_reconcile_alarm = lookup(var.app_environment, "TAP_ENV", "") == "live"
  nat_gateway_count               = var.nat_gateway_count
  nat_gateway_ids                 = module.network.nat_gateway_ids
  api_domain                      = local.api_domain
  enable_external_health_check    = var.enable_external_health_check
  external_health_check_regions   = var.external_health_check_regions
  waf_mode                        = var.waf_rate_rules_block ? var.waf_mode : "count" # alarms track the rate rules
  waf_rate_rules_block_only       = var.waf_rate_rules_block_only
  enable_backup_freshness_alarm   = var.enable_backup_freshness_alarm
  enable_renewal_alarms           = lookup(var.app_environment, "TAP_RECURRING_ENABLED", "false") == "true"
  enable_queue_emf_alarms         = var.enable_queue_emf_alarms
  enable_synthetics_canary        = var.enable_synthetics_canary
  minimal_alarms                  = var.minimal_alarms
  deployment_alarms               = var.enable_ecs_deployment_alarms || var.create_ecs_deployment_alarms
  email_all_alarm_states          = var.email_all_alarm_states # alert-noise policy rollback switch (specs/023)
  enable_security_event_rules     = var.enable_security_event_rules
  tags                            = local.tags

  # Infra readiness P0-6: the series AWS Backup publishes for the daily RDS jobs (ResourceType + BackupVaultName).
  backup_freshness_dimensions = var.db.backup_enabled ? { ResourceType = "RDS", BackupVaultName = module.backup[0].primary_vault_name } : {}

  # SIA-03: page on critical-*/sec-* alarms (and GuardDuty >= 7 via account_baseline).
  enable_paging    = var.enable_paging
  paging_endpoints = var.paging_endpoints
}

module "account_baseline" {
  source = "../account-baseline"
  count  = var.enable_account_baseline ? 1 : 0

  enable_detection_services   = var.enable_detection_services
  enable_cost_allocation_tags = var.enable_cost_allocation_tags
  enable_runtime_monitoring   = var.enable_runtime_monitoring      # SIA-18
  paging_topic_arn            = module.monitoring.paging_topic_arn # SIA-03
  enable_paging               = var.enable_paging

  name               = local.name
  region             = var.aws_region
  alerts_topic_arn   = module.monitoring.alerts_topic_arn
  monthly_budget_usd = var.monthly_budget_usd
  budget_emails      = var.alert_emails

  # Patient documents: record object-level access in CloudTrail.
  audited_bucket_arns = [module.s3_uploads.bucket_arn]

  # Root-login / IAM-change alarms from CloudTrail -> CloudWatch Logs in THIS region (no us-east-1).
  enable_security_log_alarms = var.enable_security_log_alarms
  legacy_admin_user_name     = var.legacy_admin_user_name
  protected_bucket_names     = var.protected_bucket_names
  tags                       = local.tags
}

# In-region AWS Backup vault + daily plan whenever backups are on. The cross-Region
# copy (DR key, vault, copy rule) exists only when decision D-1 sets dr_backup_region.
module "backup" {
  source = "../backup"
  count  = var.db.backup_enabled ? 1 : 0
  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  name           = local.name
  kms_key_arn    = module.kms.key_arn
  rds_arn        = module.rds.arn
  retention_days = var.db.backup_retention_days
  enable_dr_copy = var.dr_backup_region != ""

  # P3-3: staging keeps the vault (it may hold recovery points under a vault lock) but selects nothing, so no job runs.
  protect_rds = var.enable_aws_backup_plan

  enable_air_gapped_copy   = var.enable_air_gapped_backup
  s3_bucket_arns           = var.enable_uploads_backup ? [module.s3_uploads.bucket_arn] : []
  enable_restore_testing   = var.enable_backup_restore_testing
  restore_testing_schedule = var.backup_restore_testing_schedule

  restore_testing_subnet_group_name  = "${local.name}-data"
  restore_testing_security_group_ids = [module.network.security_group_ids.rds]
  air_gapped_max_retention_days      = max(35, var.db.backup_retention_days)

  # P1-4: restore-test data checks (off unless enable_restore_validation).
  enable_restore_validation             = local.restore_validation
  restore_validator_task_definition_arn = try(module.ecs.restore_validator.task_definition_arn, "")
  restore_validator_execution_role_arn  = try(module.ecs.restore_validator.execution_role_arn, "")
  restore_validator_cluster_arn         = module.ecs.cluster_arn
  restore_validator_subnet_ids          = module.network.app_subnet_ids
  restore_validator_security_group_ids  = [module.network.security_group_ids.worker]
  restore_validator_log_group_name      = module.ecs.log_group_names["ops"]
  restore_validation_alarm_topic_arn    = module.monitoring.alerts_topic_arn
  tags                                  = local.tags
}

data "aws_caller_identity" "current" {}

module "github_deploy" {
  source                = "../github-deploy"
  name                  = local.name
  oidc_provider_arn     = var.github_oidc_provider_arn
  github_repository     = var.github_repository
  github_environment    = var.github_environment
  ecr_repository_arn    = module.ecr.repository_arn
  cluster_arn           = module.ecs.cluster_arn
  passable_role_arns    = values(module.ecs.role_arns)
  migrate_log_group_arn = module.ecs.log_group_arns.migrate

  # Opt-in deploy-time permissions (off unless the platform variables are set; see ecs-deploy.sh).
  predeploy_backup_vault_arn  = var.enable_predeploy_recovery_point && var.db.backup_enabled ? module.backup[0].primary_vault_arn : ""
  predeploy_backup_role_arn   = var.enable_predeploy_recovery_point && var.db.backup_enabled ? module.backup[0].backup_role_arn : ""
  last_good_sha_parameter_arn = var.enable_last_good_sha_parameter ? "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter${local.last_good_sha_parameter_name}" : ""
  tags                        = local.tags
}

# Residency plan T16. One policy document on every log group this stack owns.
# Keys are literal so for_each is known at plan time; names may be computed.
module "log_protection" {
  count  = var.enable_log_data_protection ? 1 : 0
  source = "../log-protection"
  log_groups = merge(
    { for k, n in module.ecs.log_group_names : "ecs-${k}" => n },
    { for k, n in module.rds.log_group_names : "rds-${k}" => n },
    {
      "elasticache-slow" = module.elasticache.slow_log_group_name
      "waf"              = module.waf.log_group_name
    },
  )
}
