output "primary_vault_name" {
  value = aws_backup_vault.primary.name
}

output "primary_vault_arn" {
  value = aws_backup_vault.primary.arn
}

output "dr_copy_enabled" {
  value = var.enable_dr_copy
}

output "dr_vault_arn" {
  description = "Null unless enable_dr_copy"
  value       = try(aws_backup_vault.dr[0].arn, null)
}

output "air_gapped_vault_arn" {
  description = "Null unless enable_air_gapped_copy"
  value       = try(aws_backup_logically_air_gapped_vault.isolated[0].arn, null)
}

output "vault_locked" {
  value = var.vault_lock_enabled
}

output "plan_id" {
  value = aws_backup_plan.this.id
}

output "backup_role_arn" {
  description = "AWS Backup service role (the pre-deploy recovery point passes it to start-backup-job)"
  value       = aws_iam_role.backup.arn
}

output "restore_validator_function_name" {
  description = "P1-4: null unless restore validation is on"
  value       = try(aws_lambda_function.restore_validator[0].function_name, null)
}
