# ZiyaraTech — STAGING. Same architecture as production, smaller and
# single-AZ where that only costs availability. SYNTHETIC DATA ONLY — never
# restore production data here (SECURITY.md §5).
#
# Owner decision 2026-11-10: staging lives at ziyaratech-staging.ziyaratech.com (a subdomain of the production
# domain). Known consequence: production cookies scoped to ziyaratech.com ARE sent to this host by a browser that is also
# signed in to production. Mitigations: staging cookies are scoped to THIS host only (never the parent), test in a browser
# profile that is not signed in to production, and the unit guard staging-isolation.spec.ts pins both.

# Regions this environment may be deployed to. EMPTY ON PURPOSE: no hosting
# location is approved yet (infra/docs/SECURITY.md §6, decision D-1). With an
# empty list every plan fails closed (modules/platform variable validation and
# infra/scripts/region-gate.sh). Add a region ONLY after the hosting-location
# decision is approved in writing; aws_region below must then be a member.
approved_regions = ["eu-central-1"] # owner approval 2026-11-10: eu-central-1 for staging, same as production

# Shared with production by owner decision (2026-11-10); infra/scripts/staging-power.sh refuses any other account.
# account_id is NOT committed: staging-power.sh exports TF_VAR_account_id from the verified caller identity;
# for a manual plan, export TF_VAR_account_id=<shared account id> yourself.

# eu-central-1 is the platform's only region (D-1, 2026-10-08); staging follows production.
# approved_regions stays empty, so staging still fails closed until it is deliberately approved.
aws_region            = "eu-central-1"
availability_zone_ids = ["euc1-az1", "euc1-az2"]
vpc_cidr              = "10.30.0.0/16"
nat_gateway_count     = 1

domain           = "ziyaratech-staging.ziyaratech.com"
frontend_origins = ["https://www.ziyaratech-staging.ziyaratech.com"]
app_url          = "https://www.ziyaratech-staging.ziyaratech.com"

image_tag = "37d76fc6a065"

api = {
  cpu           = 512
  memory        = 1024
  desired_count = 1
  min_count     = 1
  max_count     = 2
  cpu_target    = 60
}

worker = {
  cpu           = 512
  memory        = 1024
  desired_count = 1
  min_count     = 1
  max_count     = 2
  cpu_target    = 70
}

# Budget: 2×2×(5+2) + 2×2×(5+1) + 10 = 62 <= 0.8 × 80 = 64
api_db_pool_max    = 5
worker_db_pool_max = 5

db = {
  engine_major_version     = "17"
  instance_class           = "db.t4g.micro"
  multi_az                 = false
  max_connections          = 80
  allocated_storage_gb     = 20
  max_allocated_storage_gb = 50
  backup_retention_days    = 7
}

redis = {
  node_type               = "cache.t4g.micro"
  num_cache_clusters      = 1
  snapshot_retention_days = 1
}

waf_mode  = "count"
dmarc_rua = "dmarc@ziyaratech.com"

app_environment = {
  EMAIL_FROM                           = "no-reply@ziyaratech-staging.ziyaratech.com"
  EMAIL_FROM_NAME                      = "ZiyaraTech Staging"
  EMAIL_ENABLED                        = "true"
  PAYMENT_PROVIDER                     = "tap" # Tap TEST (sandbox) key in zt/staging/app
  AUTH_REGISTER_OWNER_ENDPOINT_CEILING = "1000"
  DEFAULT_LOCALE                       = "ar"
  ENABLE_API_DOCS                      = "false"
  ENABLE_INTEGRATION_DOCS              = "false"

  # Tap — staging runs on sandbox keys first (runbook §4).
  TAP_ENV                      = "sandbox"
  TAP_WEBHOOK_URL              = "https://api.ziyaratech-staging.ziyaratech.com/api/v1/payments/webhooks/tap"
  TAP_RECURRING_ENABLED        = "false"
  TAP_BOOKING_PAYMENTS_ENABLED = "false"
  # PHASE 8 FLIP: the dashboard "Merchant ID" (an identifier, not a secret):
  TAP_MERCHANT_ID = "68076090"
}

app_secret_keys = [
  "JWT_ACCESS_SECRET",
  "JWT_REFRESH_SECRET",
  "CREDENTIALS_ENCRYPTION_KEY",
  "METRICS_TOKEN",
  "OPENAI_API_KEY",
  "META_APP_ID",
  "META_APP_SECRET",
  "META_EMBEDDED_SIGNUP_CONFIG_ID",
  "META_WEBHOOK_VERIFY_TOKEN",
  "EMAIL_UNSUBSCRIBE_SECRET",
  # PHASE 8 FLIP — add ONLY after the key is stored in zt/staging/app (a listed key that is absent
  # from the JSON stops every ECS task from starting). Staging carries the TEST key only.
  "TAP_TEST_SECRET_KEY",
]

alert_emails       = ["alerts@ziyaratech.com"]
monthly_budget_usd = 20 # owner ceiling 2026-11-10 (alerts only; the account-level Budget belongs to production)
dr_backup_region   = ""

# P3-3 / MON-09 (2026-11-14): staging's RDS is stopped most of the time, so the nightly AWS Backup job FAILED
# (2026-11-11, 2026-11-12) into a topic nobody confirms. RDS automated backups (7 days) stay on.
enable_aws_backup_plan = false
