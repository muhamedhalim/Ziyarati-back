# staging-state account isolation: the state bucket/KMS key are planned only when BOTH the operator-supplied
# account_id equals the EXPECTED_ACCOUNT pin in infra/scripts/staging-power.sh AND the STS caller identity is that
# account. Mocked AWS: no credentials needed, nothing is created.
#   terraform -chdir=infra/terraform/environments/staging-state init -backend=false
#   terraform -chdir=infra/terraform/environments/staging-state test
# Like the other pin tests (staging-power.test.sh, staging-isolation.spec.ts) this file repeats the pinned id on
# purpose: override_data values must be static, and a test that matches the pin proves the pin is what Terraform enforces.

mock_provider "aws" {
  source = "../../testing/aws"
}

variables {
  approved_regions = ["eu-central-1"]
  region           = "eu-central-1"
}

run "pinned_account_and_matching_sts_identity_plans" {
  command = plan

  variables {
    account_id = "270370109141"
  }

  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "270370109141" }
  }

  assert {
    condition     = aws_s3_bucket.state.bucket == "zt-staging-tfstate-${"270370109141"}"
    error_message = "The state bucket must be named for the pinned account"
  }
}

run "any_other_account_id_is_refused_even_if_well_formed" {
  command = plan

  variables {
    account_id = "000000000000"
  }

  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "000000000000" }
  }

  expect_failures = [var.account_id]
}

run "sts_identity_in_another_account_is_refused" {
  command = plan

  variables {
    account_id = "270370109141"
  }

  # Credentials resolve to a different account (e.g. a wrong profile) while the operator typed the right id.
  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "000000000000" }
  }

  expect_failures = [aws_kms_key.state, aws_s3_bucket.state]
}
