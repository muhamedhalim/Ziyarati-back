output "state_bucket" {
  value = aws_s3_bucket.state.id
}

output "state_kms_key_arn" {
  value = aws_kms_key.state.arn
}

output "github_oidc_provider_arn" {
  value = aws_iam_openid_connect_provider.github.arn
}

output "tf_plan_role_arn" {
  value = aws_iam_role.tf_plan.arn
}

output "tf_apply_role_arn" {
  value = aws_iam_role.tf_apply.arn
}

output "operator_role_arn" {
  description = "MFA-gated administrator role humans assume (null until operator_principal_arns is set)."
  value       = try(aws_iam_role.operator[0].arn, null)
}

output "assume_operator_policy_arn" {
  value = try(aws_iam_policy.assume_operator[0].arn, null)
}

output "mfa_self_service_policy_arn" {
  value = aws_iam_policy.mfa_self_service.arn
}

output "require_mfa_policy_arn" {
  value = aws_iam_policy.require_mfa.arn
}
