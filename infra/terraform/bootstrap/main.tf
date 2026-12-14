# Run ONCE per AWS account, by an admin, with LOCAL state (it creates the
# remote-state bucket everything else uses). Keep the resulting
# terraform.tfstate out of git (see infra/.gitignore); it holds no secrets.
# After the first apply, move that state into the bucket this creates so it is not
# kept only on one machine: infra/runbooks/bootstrap-state-to-s3.md (backend.s3.tf.example).
#
#   terraform -chdir=infra/terraform/bootstrap init
#   terraform -chdir=infra/terraform/bootstrap apply -var-file=production.tfvars

terraform {
  required_version = "~> 1.16.4" # P2-3: 1.16.x only, so one newer laptop cannot upgrade the state format
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      Project     = "ZiyaraTech"
      Environment = var.environment
      ManagedBy   = "Terraform"
      Component   = "bootstrap"
    }
  }
}

data "aws_partition" "current" {}

locals {
  state_bucket = "zt-${var.environment}-tfstate-${var.account_id}"
  # F-36 / R1-3: the live plan role is assumable ONLY from the default branch. It used to also trust
  # `pull_request`, which let any PR's Terraform run under a role that reads every resource and the
  # WAF edge-token. Pull requests are checked offline (fmt, validate, tests); the live plan runs
  # after merge, on master.
  gh_sub_plan = [
    "repo:${var.github_repository}:ref:refs/heads/master",
  ]
  gh_sub_apply = "repo:${var.github_repository}:environment:infra-${var.environment}"

  # Effective operator principals: explicit ARNs plus IAM user names in THIS account. The names form keeps
  # the account id out of committed tfvars; the ARN is built from var.account_id (TF_VAR_account_id).
  operator_principal_arns = concat(
    var.operator_principal_arns,
    [for n in var.operator_principal_user_names : "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:user/${n}"],
  )
  operator_enabled      = length(local.operator_principal_arns) > 0
  manage_deployer_group = var.deployer_group_name != ""
}

# ── State encryption key ─────────────────────────────────────────────────────
resource "aws_kms_key" "state" {
  # Single-Region: a multi-Region key would replicate key material to another Region.
  multi_region            = false
  description             = "Terraform state (zt-${var.environment})"
  enable_key_rotation     = true
  deletion_window_in_days = 30
}

resource "aws_kms_alias" "state" {
  name          = "alias/zt-${var.environment}-tfstate"
  target_key_id = aws_kms_key.state.key_id
}

# ── State bucket: versioned, KMS, private, TLS-only. Locking uses Terraform's
#    native S3 lockfile (use_lockfile = true) — no DynamoDB table needed. ────
resource "aws_s3_bucket" "state" {
  bucket = local.state_bucket

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.state.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    id     = "noncurrent-state-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 90
    }
  }
  depends_on = [aws_s3_bucket_versioning.state]
}

data "aws_iam_policy_document" "state_bucket" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.state.arn, "${aws_s3_bucket.state.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "state" {
  bucket = aws_s3_bucket.state.id
  policy = data.aws_iam_policy_document.state_bucket.json
}

# ── GitHub OIDC ──────────────────────────────────────────────────────────────
resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_policy_document" "tf_plan_assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    # Plans run on master only (never on a PR), so unreviewed Terraform cannot execute under this
    # role; it is also read-only AND denied log/object content (see tf_plan_deny).
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = local.gh_sub_plan
    }
  }
}

data "aws_iam_policy_document" "tf_apply_assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    # Apply only from the protected GitHub Environment (required reviewers).
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.gh_sub_apply]
    }
  }
}

# READ-ONLY: the plan job runs `terraform plan -lock=false`, so it never writes
# state or a lockfile. A malicious PR therefore cannot tamper with state.
data "aws_iam_policy_document" "state_access" {
  statement {
    sid       = "StateObjects"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.state.arn}/*"]
  }
  statement {
    sid       = "StateBucket"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.state.arn]
  }
  statement {
    sid       = "StateKey"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.state.arn]
  }
}

# ReadOnlyAccess includes object reads on every bucket and log reads on every
# log group — i.e. patient documents and application logs. The plan role needs
# neither (Terraform reads configuration, not content).
data "aws_iam_policy_document" "tf_plan_deny" {
  statement {
    sid           = "NoObjectContentExceptState"
    effect        = "Deny"
    actions       = ["s3:GetObject", "s3:GetObjectVersion"]
    not_resources = ["${aws_s3_bucket.state.arn}/*"]
  }
  statement {
    sid    = "NoLogContent"
    effect = "Deny"
    actions = [
      "logs:GetLogEvents",
      "logs:FilterLogEvents",
      "logs:GetLogRecord",
      "logs:StartQuery",
      "logs:GetQueryResults",
      "logs:StartLiveTail",
      # LSA-16: never see the original of a masked log event.
      "logs:Unmask",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "tf_plan_deny" {
  name   = "deny-content-reads"
  role   = aws_iam_role.tf_plan.id
  policy = data.aws_iam_policy_document.tf_plan_deny.json
}

resource "aws_iam_role" "tf_plan" {
  name               = "zt-${var.environment}-tf-plan"
  assume_role_policy = data.aws_iam_policy_document.tf_plan_assume.json
}

resource "aws_iam_role_policy_attachment" "tf_plan_readonly" {
  role       = aws_iam_role.tf_plan.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/ReadOnlyAccess"
}

# ReadOnlyAccess cannot read secret VALUES, which is what we want — but plan
# must read the Redis URL secret version it manages; it only needs Describe/
# GetSecretValue on that one secret, plus state access and lockfile writes.
resource "aws_iam_role_policy" "tf_plan_state" {
  name   = "state"
  role   = aws_iam_role.tf_plan.id
  policy = data.aws_iam_policy_document.state_access.json
}

data "aws_iam_policy_document" "tf_plan_managed_secret" {
  statement {
    actions = ["secretsmanager:GetSecretValue"]
    resources = [
      "arn:${data.aws_partition.current.partition}:secretsmanager:${var.aws_region}:${var.account_id}:secret:zt/${var.environment}/redis-url-*",
      # SIA-07: the WAF-only copy of the edge token (TF_VAR_edge_proxy_token), never the app JSON.
      "arn:${data.aws_partition.current.partition}:secretsmanager:${var.aws_region}:${var.account_id}:secret:zt/${var.environment}/edge-proxy-token-*",
    ]
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${var.aws_region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "tf_plan_managed_secret" {
  name   = "managed-secret"
  role   = aws_iam_role.tf_plan.id
  policy = data.aws_iam_policy_document.tf_plan_managed_secret.json
}

resource "aws_iam_role" "tf_apply" {
  name                 = "zt-${var.environment}-tf-apply"
  assume_role_policy   = data.aws_iam_policy_document.tf_apply_assume.json
  max_session_duration = 7200 # ACM/RDS creation can take > 1 h on first apply
}

# The apply role builds the whole environment (VPC, IAM, KMS, RDS ...).
# Its protection is WHO can assume it: only the protected infra-<env> GitHub
# Environment with required reviewers. SCPs (Phase 2) bound it further.
resource "aws_iam_role_policy_attachment" "tf_apply_admin" {
  role       = aws_iam_role.tf_apply.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AdministratorAccess"
}

# LSA-16: AdministratorAccess includes logs:Unmask, which would show the
# original of every masked identifier in every log group. Terraform manages the
# data-protection POLICY; it never needs to read unmasked content. Unmasking is
# break-glass only (docs/LOGGING-PRIVACY-REMEDIATION.md), not a side effect of deploying.
data "aws_iam_policy_document" "tf_apply_no_unmask" {
  statement {
    sid       = "NoUnmask"
    effect    = "Deny"
    actions   = ["logs:Unmask"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "tf_apply_no_unmask" {
  name   = "deny-log-unmask"
  role   = aws_iam_role.tf_apply.id
  policy = data.aws_iam_policy_document.tf_apply_no_unmask.json
}

# ── P0-1 / SEC-01: MFA-gated human access ───────────────────────────────────
# The only human credential used to be one long-lived AdministratorAccess key with no MFA.
# Humans now work through this role: it can be assumed only with a fresh MFA code, the
# session lasts one hour and log unmasking stays denied. The key itself is deleted by the
# owner after the role is proven (runbooks/phase1-operator-steps.md), not by Terraform.
data "aws_iam_policy_document" "operator_assume" {
  count = local.operator_enabled ? 1 : 0

  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = local.operator_principal_arns
    }
    condition {
      test     = "Bool"
      variable = "aws:MultiFactorAuthPresent"
      values   = ["true"]
    }
    condition {
      test     = "NumericLessThan"
      variable = "aws:MultiFactorAuthAge"
      values   = ["3600"]
    }
    # Optional: only from the owner's registered egress addresses. Empty (the default) = no address
    # restriction, because a home or mobile address changes and a wrong list locks the owner out of the
    # role. MFA and the one-hour MFA age stay mandatory either way.
    dynamic "condition" {
      for_each = length(var.operator_source_ips) > 0 ? [1] : []
      content {
        test     = "IpAddress"
        variable = "aws:SourceIp"
        values   = var.operator_source_ips
      }
    }
  }
}

resource "aws_iam_role" "operator" {
  count = local.operator_enabled ? 1 : 0

  name                 = "zt-${var.environment}-operator"
  assume_role_policy   = data.aws_iam_policy_document.operator_assume[0].json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "operator_admin" {
  count = local.operator_enabled ? 1 : 0

  role       = aws_iam_role.operator[0].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AdministratorAccess"
}

resource "aws_iam_role_policy" "operator_no_unmask" {
  count = local.operator_enabled ? 1 : 0

  name   = "deny-log-unmask"
  role   = aws_iam_role.operator[0].id
  policy = data.aws_iam_policy_document.tf_apply_no_unmask.json
}

# ── SIA-12: preventive guardrails on the human operator role (no Organization / SCP needed) ────
# An explicit Deny on the role binds its AdministratorAccess. Weaker than an SCP (the root user and
# the CI apply role are not covered) but it stops the two worst mistakes or misuses of a hijacked
# one-hour operator session:
#   1. turning off the audit and detection trail (CloudTrail, GuardDuty, Config, Security Hub,
#      Access Analyzer, flow logs);
#   2. creating anything outside the approved Regions (plus us-east-1, where the global services
#      IAM, Budgets, Cost Explorer and Route 53 health-check metrics live).
# Changing a guarded resource on purpose: run that one change through the reviewed CI apply role
# (tf-apply), or set operator_guardrails = false for one reviewed bootstrap apply.
locals {
  operator_allowed_regions = distinct(concat(var.approved_regions, [var.global_services_region], var.operator_extra_regions))
}

data "aws_iam_policy_document" "operator_guardrails" {
  count = local.operator_enabled && var.operator_guardrails ? 1 : 0

  statement {
    sid    = "NoAuditOrDetectionDisable"
    effect = "Deny"
    actions = [
      "cloudtrail:StopLogging",
      "cloudtrail:DeleteTrail",
      "guardduty:DeleteDetector",
      "guardduty:DisassociateFromMasterAccount",
      "guardduty:DisassociateFromAdministratorAccount",
      "guardduty:CreateIPSet",
      "guardduty:UpdateIPSet",
      "guardduty:CreateFilter",
      "guardduty:UpdateFilter",
      "config:StopConfigurationRecorder",
      "config:DeleteConfigurationRecorder",
      "config:DeleteDeliveryChannel",
      "securityhub:DisableSecurityHub",
      "access-analyzer:DeleteAnalyzer",
      "ec2:DeleteFlowLogs",
      "logs:DeleteDataProtectionPolicy",
    ]
    resources = ["*"]
  }

  statement {
    sid    = "OnlyApprovedRegions"
    effect = "Deny"
    # Global services answer in us-east-1 or have no Region; they are exempt (AWS's region-deny pattern).
    not_actions = [
      "iam:*", "sts:*",
      "account:*", "billing:*", "budgets:*", "ce:*", "cur:*", "pricing:*", "support:*", "health:*",
      "route53:*", "route53domains:*", "cloudfront:*", "globalaccelerator:*", "waf:*", "shield:*",
      "s3:GetAccountPublicAccessBlock", "s3:ListAllMyBuckets", "s3:PutAccountPublicAccessBlock",
      "tag:GetResources", "kms:ListAliases",
      "ecr-public:*", "sso:*", "notifications:*", "cloudshell:*", "aws-portal:*", "consolidatedbilling:*",
      "freetier:*", "invoicing:*", "payments:*", "tax:*",
    ]
    resources = ["*"]
    condition {
      test     = "StringNotEquals"
      variable = "aws:RequestedRegion"
      values   = local.operator_allowed_regions
    }
  }
}

resource "aws_iam_role_policy" "operator_guardrails" {
  count = local.operator_enabled && var.operator_guardrails ? 1 : 0

  name   = "guardrails"
  role   = aws_iam_role.operator[0].id
  policy = data.aws_iam_policy_document.operator_guardrails[0].json
}

# Own-MFA self-service. Scoped to the caller's own user and MFA device (the previous version allowed
# these actions on "*", i.e. enrolling or resyncing a device for ANY user). Listing devices needs "*".
data "aws_iam_policy_document" "mfa_self_service" {
  statement {
    sid       = "ListMfaDevices"
    actions   = ["iam:ListMFADevices", "iam:ListVirtualMFADevices", "iam:GetUser"]
    resources = ["*"]
  }
  statement {
    sid = "ManageOwnMfaAndPassword"
    actions = [
      "iam:CreateVirtualMFADevice",
      "iam:EnableMFADevice",
      "iam:ResyncMFADevice",
      "iam:ChangePassword",
    ]
    resources = [
      "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:user/$${aws:username}",
      "arn:${data.aws_partition.current.partition}:iam::${var.account_id}:mfa/$${aws:username}",
    ]
  }
}

resource "aws_iam_policy" "mfa_self_service" {
  name   = "zt-${var.environment}-mfa-self-service"
  policy = data.aws_iam_policy_document.mfa_self_service.json
}

# Deny everything except MFA self-service while the session has no MFA. With this attached to the human
# group, a leaked access key alone can do nothing: even AssumeRole needs the MFA code in the same call.
data "aws_iam_policy_document" "require_mfa" {
  statement {
    sid    = "DenyAllExceptMfaSetupWithoutMfa"
    effect = "Deny"
    not_actions = [
      "iam:CreateVirtualMFADevice",
      "iam:EnableMFADevice",
      "iam:ListMFADevices",
      "iam:ListVirtualMFADevices",
      "iam:ResyncMFADevice",
      "iam:GetUser",
      "iam:ChangePassword",
      "sts:GetCallerIdentity",
    ]
    resources = ["*"]
    condition {
      test     = "BoolIfExists"
      variable = "aws:MultiFactorAuthPresent"
      values   = ["false"]
    }
  }
}

resource "aws_iam_policy" "require_mfa" {
  name   = "zt-${var.environment}-require-mfa"
  policy = data.aws_iam_policy_document.require_mfa.json
}

# Groups other than the managed deployer group (that one is handled by the exclusive attachment below,
# which would remove a separately attached policy).
resource "aws_iam_group_policy_attachment" "require_mfa" {
  for_each = setsubtract(toset(var.mfa_enforced_group_names), local.manage_deployer_group ? toset([var.deployer_group_name]) : toset([]))

  group      = each.value
  policy_arn = aws_iam_policy.require_mfa.arn
}

# ── Stage 6 / IAM hardening (2026-11-16): retire standing AdministratorAccess from the human group ────
# The human IAM user's group (terraform-deployers) used to carry AdministratorAccess with no MFA. Humans now
# get only sts:AssumeRole on the MFA-gated operator role above plus own-MFA self-service. CI never used the
# user: every workflow assumes a GitHub OIDC role (tf-plan, tf-apply, github-deploy).
#
# Rollout is PHASED so no step can remove the only way in:
#   phase A (default)  deployer_group_keeps_admin = true   the group keeps AdministratorAccess AND gains the
#                      assume-operator and MFA self-service policies. Nothing is removed. The owner enrols
#                      MFA and proves the role (runbooks/iam-admin-user-hardening.md).
#   phase B            deployer_group_keeps_admin = false  AdministratorAccess is detached. Refused unless the
#                      operator role exists AND operator_role_proven = true (the owner's attestation that
#                      the role was assumed with MFA and a real command succeeded through it).
#   phase C            add the group to mfa_enforced_group_names: a leaked key without the MFA code can do
#                      nothing at all.
# Recovery if every step above fails: the root user (MFA enabled, no access keys) can re-attach the policy.
data "aws_iam_policy_document" "assume_operator" {
  count = local.operator_enabled ? 1 : 0

  statement {
    sid       = "AssumeOperatorRole"
    actions   = ["sts:AssumeRole"]
    resources = [aws_iam_role.operator[0].arn]
  }
}

resource "aws_iam_policy" "assume_operator" {
  count = local.operator_enabled ? 1 : 0

  name   = "zt-${var.environment}-assume-operator"
  policy = data.aws_iam_policy_document.assume_operator[0].json
}

resource "aws_iam_group_policy_attachments_exclusive" "deployers" {
  count = local.manage_deployer_group ? 1 : 0

  group_name = var.deployer_group_name
  policy_arns = concat(
    var.deployer_group_keeps_admin ? ["arn:${data.aws_partition.current.partition}:iam::aws:policy/AdministratorAccess"] : [],
    local.operator_enabled ? [aws_iam_policy.assume_operator[0].arn, aws_iam_policy.mfa_self_service.arn] : [],
    contains(var.mfa_enforced_group_names, var.deployer_group_name) ? [aws_iam_policy.require_mfa.arn] : [],
  )

  lifecycle {
    precondition {
      condition     = var.deployer_group_keeps_admin || (local.operator_enabled && var.operator_role_proven)
      error_message = "Refusing to detach AdministratorAccess: set operator_principal_user_names or operator_principal_arns (so the MFA operator role exists) AND operator_role_proven = true after you have assumed the role with MFA and run a real command through it."
    }
    precondition {
      condition     = !contains(var.mfa_enforced_group_names, var.deployer_group_name) || (local.operator_enabled && var.operator_role_proven)
      error_message = "Refusing to enforce MFA on the deployer group before the operator role exists and is proven (operator_role_proven = true): the long-lived key would be locked out with no way in."
    }
  }
}
