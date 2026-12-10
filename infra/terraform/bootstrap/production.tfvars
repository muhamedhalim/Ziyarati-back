environment = "production"
# account_id is NOT committed: export TF_VAR_account_id=<production account id> before plan/apply.
approved_regions = ["eu-central-1"] # D-1 confirmed by the owner in chat, 2026-10-08
aws_region       = "eu-central-1"

# P0-1 / SEC-01: humans assume zt-production-operator with MFA. Keep mfa_enforced_group_names empty
# until the owner has an MFA device and has proven the role (see runbooks/phase1-operator-steps.md).
operator_principal_user_names = ["ziyarati-terraform"] # ARN built from TF_VAR_account_id
mfa_enforced_group_names      = []

# Stage 6 / IAM hardening (2026-11-16), PHASED. Reference: infra/runbooks/iam-admin-user-hardening.md.
#   phase A (this file as committed): the group keeps AdministratorAccess and gains the assume-operator and
#     MFA self-service policies. Nothing is removed, the existing key keeps working.
#   phase B: after the owner has assumed zt-production-operator WITH MFA and run a command through it, set
#     operator_role_proven = true and deployer_group_keeps_admin = false in one reviewed change.
#   phase C: add "terraform-deployers" to mfa_enforced_group_names (needs phase B's proof as well).
deployer_group_name        = "terraform-deployers"
deployer_group_keeps_admin = false # PHASE B (prepared 2026-11-16, apply needs owner approval): detaches AdministratorAccess from the group
operator_role_proven       = true  # owner attested 2026-11-16: assumed zt-production-operator with MFA, get-caller-identity and bootstrap plan passed
# operator_source_ips      = ["203.0.113.7/32"] # optional; only with a stable egress address

# SIA-12: AWS global services answer here; the operator guardrail allows it besides approved_regions.
global_services_region = "us-east-1"
