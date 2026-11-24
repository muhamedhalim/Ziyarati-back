# Stage 6 / IAM hardening (2026-11-16): the human IAM group loses standing AdministratorAccess only through
# a phased, attested switch, and the MFA operator role has a restricted trust policy.
#   terraform -chdir=infra/terraform/bootstrap init -backend=false
#   terraform -chdir=infra/terraform/bootstrap test
# Mocked AWS: no account needed, nothing is created.

mock_provider "aws" {
  source = "../testing/aws"
}

variables {
  environment             = "production"
  account_id              = "123456789012"
  approved_regions        = ["eu-central-1"]
  global_services_region  = "us-east-1"
  aws_region              = "eu-central-1"
  github_repository       = "example/repo"
  operator_principal_arns = ["arn:aws:iam::123456789012:user/human"]
}

run "default_changes_nothing_about_the_group" {
  command = apply

  assert {
    condition     = length(aws_iam_group_policy_attachments_exclusive.deployers) == 0
    error_message = "With deployer_group_name empty the group must not be managed at all"
  }
}

run "phase_a_keeps_admin_and_adds_assume_and_self_service" {
  command = apply

  variables {
    deployer_group_name = "deployers"
  }

  assert {
    condition = (
      length(aws_iam_group_policy_attachments_exclusive.deployers) == 1 &&
      contains(aws_iam_group_policy_attachments_exclusive.deployers[0].policy_arns, "arn:aws:iam::aws:policy/AdministratorAccess") &&
      length(aws_iam_group_policy_attachments_exclusive.deployers[0].policy_arns) == 3
    )
    error_message = "Phase A must keep AdministratorAccess and add exactly the assume-operator and MFA self-service policies"
  }
}

run "phase_b_removes_admin_only_when_operator_role_is_proven" {
  command = apply

  variables {
    deployer_group_name        = "deployers"
    deployer_group_keeps_admin = false
    operator_role_proven       = true
  }

  assert {
    condition = (
      !contains(aws_iam_group_policy_attachments_exclusive.deployers[0].policy_arns, "arn:aws:iam::aws:policy/AdministratorAccess") &&
      length(aws_iam_group_policy_attachments_exclusive.deployers[0].policy_arns) == 2
    )
    error_message = "Phase B must leave only assume-operator and MFA self-service"
  }
}

run "phase_b_is_refused_without_the_attestation" {
  command = plan

  variables {
    deployer_group_name        = "deployers"
    deployer_group_keeps_admin = false
  }

  expect_failures = [aws_iam_group_policy_attachments_exclusive.deployers]
}

run "phase_b_is_refused_when_no_operator_role_exists" {
  command = plan

  variables {
    operator_principal_arns    = []
    deployer_group_name        = "deployers"
    deployer_group_keeps_admin = false
    operator_role_proven       = true
  }

  expect_failures = [aws_iam_group_policy_attachments_exclusive.deployers]
}

run "mfa_enforcement_is_refused_before_the_role_is_proven" {
  command = plan

  variables {
    deployer_group_name      = "deployers"
    mfa_enforced_group_names = ["deployers"]
  }

  expect_failures = [aws_iam_group_policy_attachments_exclusive.deployers]
}

run "phase_c_adds_the_deny_without_mfa_policy" {
  command = apply

  variables {
    deployer_group_name        = "deployers"
    deployer_group_keeps_admin = false
    operator_role_proven       = true
    mfa_enforced_group_names   = ["deployers"]
  }

  assert {
    condition     = length(aws_iam_group_policy_attachments_exclusive.deployers[0].policy_arns) == 3
    error_message = "Phase C: assume-operator, self-service and the deny-without-MFA policy"
  }

  assert {
    condition     = length(aws_iam_group_policy_attachment.require_mfa) == 0
    error_message = "The managed group must not also get a separate require-mfa attachment (the exclusive resource would remove it)"
  }
}

run "operator_trust_requires_fresh_mfa_and_names_only_the_listed_users" {
  command = plan

  assert {
    condition = (
      anytrue([for c in data.aws_iam_policy_document.operator_assume[0].statement[0].condition : c.variable == "aws:MultiFactorAuthPresent" && contains(c.values, "true")]) &&
      anytrue([for c in data.aws_iam_policy_document.operator_assume[0].statement[0].condition : c.variable == "aws:MultiFactorAuthAge" && contains(c.values, "3600")]) &&
      !anytrue([for c in data.aws_iam_policy_document.operator_assume[0].statement[0].condition : c.variable == "aws:SourceIp"]) &&
      one([for p in data.aws_iam_policy_document.operator_assume[0].statement[0].principals : p.identifiers if p.type == "AWS"]) == toset(["arn:aws:iam::123456789012:user/human"])
    )
    error_message = "Operator trust: MFA present, MFA age limit, only the listed users, no address condition by default"
  }

  assert {
    condition     = aws_iam_role.operator[0].max_session_duration == 3600
    error_message = "Operator sessions last one hour"
  }
}

run "operator_trust_can_be_restricted_to_addresses" {
  command = plan

  variables {
    operator_source_ips = ["203.0.113.7/32"]
  }

  assert {
    condition     = anytrue([for c in data.aws_iam_policy_document.operator_assume[0].statement[0].condition : c.variable == "aws:SourceIp" && contains(c.values, "203.0.113.7/32")])
    error_message = "operator_source_ips must appear as an aws:SourceIp condition"
  }
}

run "operator_source_ips_must_be_cidrs" {
  command = plan

  variables {
    operator_source_ips = ["not-a-cidr"]
  }

  expect_failures = [var.operator_source_ips]
}

run "self_service_is_scoped_to_the_callers_own_user_and_device" {
  command = plan

  assert {
    condition = (
      anytrue([for r in data.aws_iam_policy_document.mfa_self_service.statement[1].resources : endswith(r, ":user/$${aws:username}")]) &&
      anytrue([for r in data.aws_iam_policy_document.mfa_self_service.statement[1].resources : endswith(r, ":mfa/$${aws:username}")]) &&
      !contains(data.aws_iam_policy_document.mfa_self_service.statement[1].resources, "*")
    )
    error_message = "MFA enrolment must be limited to the own user and own MFA device of the caller, never another user"
  }
}

run "ci_oidc_roles_are_unchanged_by_the_hardening" {
  command = plan

  assert {
    condition = (
      contains(data.aws_iam_policy_document.tf_apply_assume.statement[0].actions, "sts:AssumeRoleWithWebIdentity") &&
      anytrue([for c in data.aws_iam_policy_document.tf_apply_assume.statement[0].condition : c.variable == "token.actions.githubusercontent.com:sub" && toset(c.values) == toset(["repo:example/repo:environment:infra-production"])]) &&
      contains(data.aws_iam_policy_document.tf_plan_assume.statement[0].actions, "sts:AssumeRoleWithWebIdentity") &&
      anytrue([for c in data.aws_iam_policy_document.tf_plan_assume.statement[0].condition : c.variable == "token.actions.githubusercontent.com:sub" && toset(c.values) == toset(["repo:example/repo:ref:refs/heads/master"])])
    )
    error_message = "The GitHub OIDC apply and plan roles must still trust only the protected environment and master, through web identity (no long-lived key involved)"
  }
}

run "sia12_operator_guardrails_deny_audit_disable_and_foreign_regions" {
  command = apply

  assert {
    condition     = length(aws_iam_role_policy.operator_guardrails) == 1
    error_message = "SIA-12: the operator role must carry the guardrail policy by default"
  }

  assert {
    condition = anytrue([
      for s in data.aws_iam_policy_document.operator_guardrails[0].statement :
      s.sid == "NoAuditOrDetectionDisable" && s.effect == "Deny" &&
      contains(s.actions, "cloudtrail:StopLogging") && contains(s.actions, "guardduty:DeleteDetector")
    ])
    error_message = "SIA-12: audit/detection disable actions must be denied"
  }

  assert {
    condition = anytrue([
      for s in data.aws_iam_policy_document.operator_guardrails[0].statement :
      s.sid == "OnlyApprovedRegions" && s.effect == "Deny" &&
      toset(one([for c in s.condition : c.values if c.variable == "aws:RequestedRegion"])) == toset(["eu-central-1", "us-east-1"])
    ])
    error_message = "SIA-12: only the approved Regions plus us-east-1 may be used"
  }
}

run "sia12_guardrails_can_be_lifted_for_one_reviewed_apply" {
  command = apply

  variables {
    operator_guardrails = false
  }

  assert {
    condition     = length(aws_iam_role_policy.operator_guardrails) == 0
    error_message = "operator_guardrails = false must remove the guardrail policy"
  }
}
