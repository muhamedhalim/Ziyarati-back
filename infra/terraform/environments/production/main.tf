terraform {
  required_version = "~> 1.16.4" # P2-3: 1.16.x only, so one newer laptop cannot upgrade the state format

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }

  # Partial configuration: bucket + region + key + kms_key_id come from backend.hcl
  # (terraform init -backend-config=backend.hcl). Native S3 lockfile — no
  # DynamoDB table.
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}


locals {
  # Account-specific names are derived from var.account_id (TF_VAR_account_id in CI and locally) so that
  # committed tfvars never carry the account id. Explicit lists stay supported and are kept first.
  db_access_operator_arns = concat(
    var.db_access_operator_arns,
    [for n in var.db_access_operator_user_names : "arn:aws:iam::${var.account_id}:user/${n}"],
  )
  protected_bucket_names = concat(
    var.protected_bucket_names,
    var.protect_state_bucket ? ["zt-${var.environment}-tfstate-${var.account_id}"] : [],
  )

  default_tags = {
    Project     = "ZiyaraTech"
    Environment = var.environment
    ManagedBy   = "Terraform"
    # Conservative label for the whole stack: it holds patient health data.
    # It is a classification, NOT a statement about where the data may live.
    DataClassification = "restricted-health"
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = merge(local.default_tags, { Region = var.aws_region })
  }
}

# Decision D-1 DR copy region (falls back to the primary region when disabled;
# nothing is created through it then).
provider "aws" {
  alias               = "dr"
  region              = var.dr_backup_region != "" ? var.dr_backup_region : var.aws_region
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = local.default_tags
  }
}

module "platform" {
  source = "../../modules/platform"
  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  environment              = var.environment
  approved_regions         = var.approved_regions
  approved_dr_destinations = var.approved_dr_destinations
  aws_region               = var.aws_region
  availability_zone_ids    = var.availability_zone_ids
  vpc_cidr                 = var.vpc_cidr
  nat_gateway_count        = var.nat_gateway_count
  nat_route_mode           = var.nat_route_mode

  domain       = var.domain
  email_domain = var.domain
  # Cookie scope. Same-origin proxy (default): all three staff cookies on the parent
  # domain. Direct API routing (P9): only the readable csrf hint is shared; the
  # access/refresh cookies stay host-only on the API host. No leading dot — the
  # API rejects ".example.com" at boot.
  cookie_domain      = var.direct_api_routing ? "" : var.domain
  csrf_cookie_domain = var.direct_api_routing ? var.domain : ""
  frontend_origins   = var.frontend_origins
  app_url            = var.app_url

  enable_interface_endpoints = var.enable_interface_endpoints
  enable_db_access           = var.enable_db_access
  db_access_operator_arns    = local.db_access_operator_arns

  enable_log_data_protection = var.enable_log_data_protection

  image_tag               = var.image_tag
  api                     = var.api
  worker                  = var.worker
  api_db_pool_max         = var.api_db_pool_max
  worker_db_pool_max      = var.worker_db_pool_max
  app_environment         = var.app_environment
  api_app_secret_keys     = var.app_secret_keys
  worker_app_secret_keys  = var.app_secret_keys
  migrate_app_secret_keys = []

  db    = var.db
  redis = var.redis

  waf_mode                   = var.waf_mode
  waf_rate_rules_block       = var.waf_rate_rules_block
  api_container_health_check = var.api_container_health_check
  waf_rate_rules_block_only  = var.waf_rate_rules_block_only

  enable_predeploy_recovery_point = var.enable_predeploy_recovery_point
  enable_last_good_sha_parameter  = var.enable_last_good_sha_parameter
  enable_malware_scan             = var.enable_malware_scan
  enable_field_encryption_key     = var.enable_field_encryption_key
  enable_security_log_alarms      = var.enable_security_log_alarms
  legacy_admin_user_name          = var.legacy_admin_user_name
  protected_bucket_names          = local.protected_bucket_names

  external_health_check_regions = var.external_health_check_regions

  edge_proxy_token = var.edge_proxy_token
  dmarc_rua        = var.dmarc_rua
  dmarc_policy     = var.dmarc_policy
  dmarc_pct        = var.dmarc_pct

  alert_emails       = var.alert_emails
  monthly_budget_usd = var.monthly_budget_usd
  dr_backup_region   = var.dr_backup_region

  enable_air_gapped_backup      = var.enable_air_gapped_backup
  enable_queue_emf_alarms       = var.enable_queue_emf_alarms
  enable_cost_allocation_tags   = var.enable_cost_allocation_tags
  enable_detection_services     = var.enable_detection_services
  enable_uploads_backup         = var.enable_uploads_backup
  enable_backup_restore_testing = var.enable_backup_restore_testing
  enable_backup_freshness_alarm = var.enable_backup_freshness_alarm
  enable_restore_validation     = var.enable_restore_validation
  enable_ecs_deployment_alarms  = var.enable_ecs_deployment_alarms
  email_all_alarm_states        = var.email_all_alarm_states
  enable_synthetics_canary      = var.enable_synthetics_canary

  # SIA-21: 90 days of app, WAF, RDS and ElastiCache logs (was 30) so an intrusion found late can
  # still be reconstructed. ALB access logs follow (S3 lifecycle). CloudTrail stays 365 days.
  log_retention_days            = 90
  alb_access_log_retention_days = 90
  deletion_protection           = true
  enable_execute_command        = false

  # SIA-19 / P2-05: only the worker may delete object versions (infra/docs/STORAGE-PURGE-ROLLOUT.md).
  restrict_api_version_purge = var.restrict_api_version_purge

  # SIA-03 paging, SIA-18 runtime monitoring, SIA-13 WAF coverage, SIA-14 network depth.
  enable_paging = var.enable_paging
  # SIA-03 (2026-11-24): the confirmed alert mailboxes (already committed in alert_emails) are always
  # paged, so every apply (CI or operator) keeps the same subscriptions and the drift job stays quiet.
  # Phone numbers / incident-tool URLs still come only from TF_VAR_paging_endpoints.
  paging_endpoints = concat(
    [for e in var.alert_emails : { protocol = "email", endpoint = e }],
    var.paging_endpoints,
  )
  enable_runtime_monitoring      = var.enable_runtime_monitoring
  waf_extended_rule_groups       = var.waf_extended_rule_groups
  waf_extended_rule_groups_block = var.waf_extended_rule_groups_block
  waf_bot_control                = var.waf_bot_control
  waf_anonymous_ip_block         = var.waf_anonymous_ip_block
  enable_data_subnet_nacl        = var.enable_data_subnet_nacl
  enable_dns_firewall            = var.enable_dns_firewall
  dns_firewall_action            = var.dns_firewall_action

  # SIA-10: api + worker on the non-owner runtime role (infra/runbooks/db-runtime-role.md).
  db_runtime_role_enabled = var.db_runtime_role_enabled

  github_oidc_provider_arn = "arn:aws:iam::${var.account_id}:oidc-provider/token.actions.githubusercontent.com"
  github_repository        = var.github_repository
  github_environment       = "production"
}
