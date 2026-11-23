# Break-glass human access to the private RDS instance (DBeaver, psql) through SSM
# port forwarding. There is no inbound path to this host at all: no public IP, no
# key pair, no ingress rule. Reachability is the SSM agent dialling OUT over the NAT.
#
#   aws ssm start-session --target <instance_id> \
#     --document-name AWS-StartPortForwardingSessionToRemoteHost \
#     --parameters host=<rds>,portNumber=5432,localPortNumber=15432
#
# Terraform creates the credential *container*; the value is written out-of-band
# (infra/scripts/db-readonly-setup.py) so the password never enters state or git.

locals {
  tags = merge(var.tags, { Component = "db-access" })
}

# Latest AL2023 arm64 AMI. Pinned after creation (ignore_changes) so a new AMI
# release never replaces the host on a later apply.
data "aws_ssm_parameter" "ami" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

# ── Network: no inbound, egress only to Postgres + HTTPS ─────────────────────
resource "aws_security_group" "this" {
  name        = "${var.name}-dbaccess"
  description = "DB access bastion: no inbound; egress to RDS 5432 and HTTPS (SSM via NAT)"
  vpc_id      = var.vpc_id
  tags        = merge(local.tags, { Name = "${var.name}-dbaccess" })
}

resource "aws_vpc_security_group_egress_rule" "postgres" {
  security_group_id            = aws_security_group.this.id
  description                  = "Postgres to RDS"
  referenced_security_group_id = var.rds_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

# SSM / SSM Messages / EC2 Messages are public AWS addresses reached through the
# NAT (this stack has no SSM interface endpoints); they cannot be narrowed to a
# CIDR. Same posture as the task groups.
resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.this.id
  description       = "HTTPS egress via NAT (SSM agent)"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_ingress_rule" "rds_from_bastion" {
  security_group_id            = var.rds_security_group_id
  description                  = "Postgres from db-access bastion (SSM tunnel)"
  referenced_security_group_id = aws_security_group.this.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

# ── IAM: SSM core only. No Secrets Manager, no KMS, no S3. ───────────────────
data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "this" {
  name               = "${var.name}-dbaccess"
  assume_role_policy = data.aws_iam_policy_document.assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy_attachment" "ssm_core" {
  role       = aws_iam_role.this.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "this" {
  name = "${var.name}-dbaccess"
  role = aws_iam_role.this.name
  tags = local.tags
}

# ── Who may open a tunnel ────────────────────────────────────────────────────
# SSM authorisation is identity-based: a principal can start a session only if one of ITS policies
# allows ssm:StartSession on this instance. This managed policy is the least-privilege grant (this one
# instance, this one port-forward document, own sessions only). It is created UNATTACHED; attach it to
# the named operator(s). Principals with account-wide admin can still start sessions; that cannot be
# narrowed from here (see infra/runbooks/db-access.md).
data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

data "aws_iam_policy_document" "sessions" {
  statement {
    sid     = "TunnelToThisHostOnly"
    actions = ["ssm:StartSession"]
    resources = [
      aws_instance.this.arn,
      "arn:aws:ssm:${data.aws_region.current.region}::document/AWS-StartPortForwardingSessionToRemoteHost",
    ]
  }
  statement {
    sid       = "OwnSessionsOnly"
    actions   = ["ssm:TerminateSession", "ssm:ResumeSession"]
    resources = ["arn:aws:ssm:*:${data.aws_caller_identity.current.account_id}:session/$${aws:userid}-*"]
  }
  statement {
    sid       = "FindTheHost"
    actions   = ["ec2:DescribeInstances", "ssm:DescribeInstanceInformation", "ssm:DescribeSessions"]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "sessions" {
  name        = "${var.name}-dbaccess-sessions"
  description = "Start SSM port-forward sessions to the db-access bastion only. Attach to named operators."
  policy      = data.aws_iam_policy_document.sessions.json
  tags        = local.tags
}

# ── Host ─────────────────────────────────────────────────────────────────────
resource "aws_instance" "this" {
  ami                         = data.aws_ssm_parameter.ami.insecure_value
  instance_type               = var.instance_type
  subnet_id                   = var.subnet_id
  vpc_security_group_ids      = [aws_security_group.this.id]
  iam_instance_profile        = aws_iam_instance_profile.this.name
  associate_public_ip_address = false
  monitoring                  = false

  metadata_options {
    http_tokens                 = "required" # IMDSv2 only
    http_put_response_hop_limit = 1
    http_endpoint               = "enabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_gb
    encrypted             = true
    delete_on_termination = true
  }

  tags = merge(local.tags, { Name = "${var.name}-dbaccess" })

  lifecycle {
    ignore_changes = [ami]
  }
}

# ── Read-only credential container (value written out-of-band) ───────────────
resource "aws_secretsmanager_secret" "readonly" {
  name                    = "${var.secret_prefix}/db-readonly"
  description             = "JSON {username,password,host,port,dbname} for the ziyarati_readonly role (human browsing via the SSM tunnel). Written by infra/scripts/db-readonly-setup.py"
  kms_key_id              = var.kms_key_arn
  recovery_window_in_days = var.recovery_window_in_days
  tags                    = local.tags
}

# Value access is limited to the named operators. This is an explicit Deny, so it binds
# AdministratorAccess too; it deliberately leaves the management actions (PutResourcePolicy,
# DeleteSecret, DescribeSecret) alone so Terraform can still destroy or repair the secret.
data "aws_iam_policy_document" "readonly_secret" {
  statement {
    sid       = "OnlyNamedOperatorsTouchTheValue"
    effect    = "Deny"
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue", "secretsmanager:UpdateSecret", "secretsmanager:RestoreSecret"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = var.operator_principal_arns
    }
  }
}

resource "aws_secretsmanager_secret_policy" "readonly" {
  secret_arn = aws_secretsmanager_secret.readonly.arn
  policy     = data.aws_iam_policy_document.readonly_secret.json
}

# -- SIA-23: patch management -------------------------------------------------
# The host is pinned to its first AMI (ignore_changes above), so OS updates come from SSM Patch
# Manager instead: AWS-RunPatchBaseline (Install) with the AWS default AL2023 baseline, daily. The
# host is powered on demand (infra/scripts/db-access-power.sh); State Manager runs a missed
# association when the instance next comes online, so every start brings it up to date. NoReboot:
# an operator tunnel is never cut by a patch; a kernel update takes effect at the next start.
resource "aws_ssm_association" "patch" {
  count = var.enable_patching ? 1 : 0

  name                        = "AWS-RunPatchBaseline"
  association_name            = "${var.name}-dbaccess-patch"
  schedule_expression         = "rate(1 day)"
  apply_only_at_cron_interval = false
  compliance_severity         = "HIGH"
  max_concurrency             = "1"
  max_errors                  = "1"

  parameters = {
    Operation    = "Install"
    RebootOption = "NoReboot"
  }

  targets {
    key    = "InstanceIds"
    values = [aws_instance.this.id]
  }
}
