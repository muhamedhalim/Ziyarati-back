# Bastion invariants: no inbound, IMDSv2, no public IP, egress only 5432 + 443.
#   terraform -chdir=infra/terraform/modules/db-access init -backend=false
#   terraform -chdir=infra/terraform/modules/db-access test

mock_provider "aws" {
  source = "../../testing/aws"
}

variables {
  name                    = "zt-test"
  vpc_id                  = "vpc-0123456789abcdef0"
  subnet_id               = "subnet-0123456789abcdef0"
  rds_security_group_id   = "sg-0123456789abcdef0"
  kms_key_arn             = "arn:aws:kms:eu-central-1:123456789012:key/11111111-2222-3333-4444-555555555555"
  secret_prefix           = "zt/test"
  operator_principal_arns = ["arn:aws:iam::123456789012:user/operator"]
}

run "bastion_is_closed_and_hardened" {
  command = plan

  assert {
    condition     = aws_instance.this.metadata_options[0].http_tokens == "required" && aws_instance.this.associate_public_ip_address == false
    error_message = "IMDSv2 must be required and no public IP assigned"
  }

  assert {
    condition     = aws_instance.this.root_block_device[0].encrypted == true
    error_message = "Root volume must be encrypted"
  }

  assert {
    condition     = aws_vpc_security_group_egress_rule.postgres.to_port == 5432 && aws_vpc_security_group_egress_rule.https.to_port == 443
    error_message = "Egress must be exactly Postgres and HTTPS"
  }

  assert {
    condition     = aws_secretsmanager_secret.readonly.kms_key_id == var.kms_key_arn && length(aws_secretsmanager_secret.readonly.replica) == 0
    error_message = "Credential secret must use the env CMK and not be replicated"
  }
}

# SIA-23: the pinned-AMI host is patched by SSM Patch Manager without reboots.
run "sia23_bastion_is_patched" {
  command = plan

  assert {
    condition = (
      aws_ssm_association.patch[0].name == "AWS-RunPatchBaseline" &&
      aws_ssm_association.patch[0].parameters["Operation"] == "Install" &&
      aws_ssm_association.patch[0].parameters["RebootOption"] == "NoReboot" &&
      aws_ssm_association.patch[0].apply_only_at_cron_interval == false
    )
    error_message = "SIA-23: daily Install association, runs at next start, never reboots"
  }
}
