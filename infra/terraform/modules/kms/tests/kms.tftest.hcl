# Residency control: the data key is a single-Region key (a multi-Region key
# replicates key material to another Region), rotates, and has a deletion window.
#   terraform -chdir=infra/terraform/modules/kms init -backend=false
#   terraform -chdir=infra/terraform/modules/kms test

mock_provider "aws" {
  source = "../../testing/aws"
}

variables {
  name   = "zt-test"
  region = "me-central-1"
}

run "data_key_is_single_region_and_rotating" {
  command = plan

  assert {
    condition     = aws_kms_key.data.multi_region == false
    error_message = "The data key must not be a multi-Region key"
  }

  assert {
    condition     = aws_kms_key.data.enable_key_rotation
    error_message = "Key rotation must stay enabled"
  }

  assert {
    condition     = aws_kms_key.data.deletion_window_in_days >= 30
    error_message = "A scheduled key deletion crypto-shreds every backup; keep the 30-day window"
  }
}

# F-20: the patient-identifier key is opt-in, single-Region and rotating.
run "field_key_absent_by_default" {
  command = plan

  assert {
    condition     = length(aws_kms_key.field) == 0
    error_message = "The patient-identifier key must not exist unless enable_field_encryption_key = true"
  }
}

run "field_key_is_single_region_and_rotating_when_enabled" {
  command = plan

  variables {
    enable_field_encryption_key = true
  }

  assert {
    condition     = aws_kms_key.field[0].multi_region == false && aws_kms_key.field[0].enable_key_rotation
    error_message = "The patient-identifier key must be single-Region and rotate"
  }
}
