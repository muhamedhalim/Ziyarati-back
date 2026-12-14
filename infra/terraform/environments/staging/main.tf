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

  # Staging shares the production AWS account (owner decision 2026-11-10). Two consequences,
  # both pinned here so a plan can never touch production's account-wide singletons or share its images:
  #  - CloudTrail, GuardDuty, Access Analyzer and Budgets are owned by the production stack: never create them again.
  #  - its own ECR repository, so staging never pulls or overwrites a production image.
  enable_account_baseline = false

  # On-demand, $20/month ceiling: no per-alarm charges, no account-wide duplicate alerts, no external health check
  # (it would report DOWN every time staging is stopped).
  minimal_alarms               = true
  enable_security_event_rules  = false
  enable_external_health_check = false
  ecr_repository_name          = "ziyaratech-staging/backend"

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

  waf_mode         = var.waf_mode
  edge_proxy_token = var.edge_proxy_token

  external_health_check_regions = var.external_health_check_regions

  dmarc_rua = var.dmarc_rua

  alert_emails       = var.alert_emails
  monthly_budget_usd = var.monthly_budget_usd
  dr_backup_region   = var.dr_backup_region

  enable_aws_backup_plan = var.enable_aws_backup_plan

  # specs/023 rehearsals (all off by default; staging/rehearsal-023.tfvars turns them on for a session).
  create_ecs_deployment_alarms          = var.create_ecs_deployment_alarms
  enable_ecs_deployment_alarms          = var.enable_ecs_deployment_alarms
  enable_backup_restore_testing         = var.enable_backup_restore_testing
  backup_restore_testing_schedule       = var.backup_restore_testing_schedule
  enable_restore_validation             = var.enable_restore_validation
  restore_validation_max_data_age_hours = var.restore_validation_max_data_age_hours

  log_retention_days  = 14
  deletion_protection = false
  # R2-6 / F-47: staging shares the production account; an interactive shell into its tasks is
  # opt-in for a debugging session (set true, apply, set back), never the default.
  enable_execute_command = false

  # SIA-10: api + worker on the non-owner runtime role (infra/runbooks/db-runtime-role.md).
  db_runtime_role_enabled = var.db_runtime_role_enabled

  github_oidc_provider_arn = "arn:aws:iam::${var.account_id}:oidc-provider/token.actions.githubusercontent.com"
  github_repository        = var.github_repository
  github_environment       = "staging"
}
