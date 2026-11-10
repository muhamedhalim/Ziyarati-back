output "key_arn" {
  value = aws_kms_key.data.arn
}

output "key_id" {
  value = aws_kms_key.data.key_id
}

output "field_key_arn" {
  description = "ARN of the patient-identifier key, or null when it is not created"
  value       = try(aws_kms_key.field[0].arn, null)
}
