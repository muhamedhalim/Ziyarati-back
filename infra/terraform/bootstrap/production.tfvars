environment      = "production"
account_id       = "270370109141"
approved_regions = ["eu-central-1"] # D-1 confirmed by the owner in chat, 2026-10-08
aws_region       = "eu-central-1"

# P0-1 / SEC-01: humans assume zt-production-operator with MFA. Keep mfa_enforced_group_names empty
# until the owner has an MFA device and has proven the role (see runbooks/phase1-operator-steps.md).
operator_principal_arns  = ["arn:aws:iam::270370109141:user/ziyarati-terraform"]
mfa_enforced_group_names = []
