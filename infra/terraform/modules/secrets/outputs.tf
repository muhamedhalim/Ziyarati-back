output "database_url_arn" {
  value = aws_secretsmanager_secret.database_url.arn
}

output "database_url_runtime_arn" {
  value = aws_secretsmanager_secret.database_url_runtime.arn
}

output "redis_url_arn" {
  value = aws_secretsmanager_secret.redis_url.arn
}

output "app_arn" {
  value = aws_secretsmanager_secret.app.arn
}

output "all_arns" {
  value = [
    aws_secretsmanager_secret.database_url.arn,
    aws_secretsmanager_secret.database_url_runtime.arn,
    aws_secretsmanager_secret.redis_url.arn,
    aws_secretsmanager_secret.app.arn,
  ]
}

output "edge_proxy_token_arn" {
  description = "SIA-07: the WAF-only copy of EDGE_PROXY_TOKEN (read by the Terraform CI jobs)"
  value       = aws_secretsmanager_secret.edge_proxy_token.arn
}
