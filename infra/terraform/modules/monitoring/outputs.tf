output "alerts_topic_arn" {
  value = aws_sns_topic.alerts.arn
}

output "alarm_names" {
  value = concat(
    [for a in aws_cloudwatch_metric_alarm.simple : a.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.alb_5xx_rate : a.alarm_name],
  )
}

output "dashboard_name" {
  value = aws_cloudwatch_dashboard.this.dashboard_name
}

output "infra_events_topic_arn" {
  value = aws_sns_topic.infra_events.arn
}

output "external_health_check_regions" {
  description = "Probe locations requested for the external health check (null = AWS default)"
  value       = local.external_health_check_regions
}

output "paging_topic_arn" {
  description = "SIA-03 paging topic (null when paging is disabled)"
  value       = var.enable_paging ? aws_sns_topic.paging[0].arn : null
}

output "deployment_alarm_names" {
  description = "P1-3: alarm names for ECS deployment rollback (empty unless deployment_alarms). Strings, so the ECS service can use them without a module cycle; terraform_data.deployment_alarms_exist guards that both alarms are created."
  value       = local.deployment_alarm_names
}

output "api_availability_alarm_name" {
  description = "The composite alarm that mails once per API outage (null when the catalogue is minimal or email_all_alarm_states is set)."
  value       = local.group_api_availability ? aws_cloudwatch_composite_alarm.api_availability[0].alarm_name : null
}
