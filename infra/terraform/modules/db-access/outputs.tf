output "instance_id" {
  value = aws_instance.this.id
}

output "security_group_id" {
  value = aws_security_group.this.id
}

output "readonly_secret_arn" {
  value = aws_secretsmanager_secret.readonly.arn
}
