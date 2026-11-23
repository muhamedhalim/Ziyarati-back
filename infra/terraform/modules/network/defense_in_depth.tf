# SIA-14 — network defence in depth behind the security groups.
#
# 1. Data-subnet NACL: the data tier (RDS, Valkey) accepts only PostgreSQL and Valkey from the app
#    subnets, plus anything from its own tier (Valkey replica sync, a future Multi-AZ standby).
#    Stateless, so the reply to an app-tier client goes back out on ephemeral ports. Everything
#    else is dropped even if a security group is later widened by mistake.
# 2. ACCEPT flow logs for the data subnets (low volume) so forensics can see WHO talked to the
#    database, not only rejected attempts (the VPC-wide flow log is REJECT-only).
# 3. Route 53 Resolver DNS Firewall on the VPC: DNS-tunnelling and DGA detection (no list needed)
#    plus any AWS managed threat domain lists named by id. ALERT first, BLOCK after review.
#    Queries are logged to CloudWatch so ALERT decisions can be reviewed.

locals {
  data_nacl_ports = { postgres = 5432, valkey = 6379 }
  data_nacl_ingress = merge(
    {
      for pair in setproduct(range(local.az_count), keys(local.data_nacl_ports)) :
      "app${pair[0]}-${pair[1]}" => {
        rule_number = 100 + pair[0] * 10 + index(keys(local.data_nacl_ports), pair[1])
        cidr        = local.app_cidrs[pair[0]]
        protocol    = "tcp"
        from_port   = local.data_nacl_ports[pair[1]]
        to_port     = local.data_nacl_ports[pair[1]]
      }
    },
    {
      for i in range(local.az_count) : "data${i}" => {
        rule_number = 200 + i
        cidr        = local.data_cidrs[i]
        protocol    = "-1"
        from_port   = 0
        to_port     = 0
      }
    },
  )
  data_nacl_egress = merge(
    {
      for i in range(local.az_count) : "app${i}-ephemeral" => {
        rule_number = 100 + i
        cidr        = local.app_cidrs[i]
        protocol    = "tcp"
        from_port   = 1024
        to_port     = 65535
      }
    },
    {
      for i in range(local.az_count) : "data${i}" => {
        rule_number = 200 + i
        cidr        = local.data_cidrs[i]
        protocol    = "-1"
        from_port   = 0
        to_port     = 0
      }
    },
  )
}

resource "aws_network_acl" "data" {
  count = var.enable_data_subnet_nacl ? 1 : 0

  vpc_id     = aws_vpc.this.id
  subnet_ids = aws_subnet.data[*].id
  tags       = merge(local.tags, { Name = "${var.name}-data-nacl" })
}

resource "aws_network_acl_rule" "data_ingress" {
  for_each = var.enable_data_subnet_nacl ? local.data_nacl_ingress : {}

  network_acl_id = aws_network_acl.data[0].id
  egress         = false
  rule_number    = each.value.rule_number
  rule_action    = "allow"
  protocol       = each.value.protocol
  cidr_block     = each.value.cidr
  from_port      = each.value.from_port
  to_port        = each.value.to_port
}

resource "aws_network_acl_rule" "data_egress" {
  for_each = var.enable_data_subnet_nacl ? local.data_nacl_egress : {}

  network_acl_id = aws_network_acl.data[0].id
  egress         = true
  rule_number    = each.value.rule_number
  rule_action    = "allow"
  protocol       = each.value.protocol
  cidr_block     = each.value.cidr
  from_port      = each.value.from_port
  to_port        = each.value.to_port
}

resource "aws_flow_log" "data_accept" {
  count = var.enable_flow_logs && var.enable_data_subnet_accept_logs ? local.az_count : 0

  subnet_id                = aws_subnet.data[count.index].id
  traffic_type             = "ALL"
  log_destination_type     = "s3"
  log_destination          = aws_s3_bucket.flow_logs[0].arn
  max_aggregation_interval = 600
  tags                     = merge(local.tags, { Name = "${var.name}-data-${count.index}-flow-log" })

  depends_on = [aws_s3_bucket_policy.flow_logs]
}

# ── DNS Firewall ──────────────────────────────────────────────────────────────
resource "aws_route53_resolver_firewall_rule_group" "this" {
  count = var.enable_dns_firewall ? 1 : 0

  name = "${var.name}-dns-firewall"
  tags = local.tags
}

resource "aws_route53_resolver_firewall_rule" "tunneling" {
  count = var.enable_dns_firewall ? 1 : 0

  name                   = "${var.name}-dns-tunneling"
  firewall_rule_group_id = aws_route53_resolver_firewall_rule_group.this[0].id
  priority               = 100
  action                 = var.dns_firewall_action
  block_response         = var.dns_firewall_action == "BLOCK" ? "NODATA" : null
  dns_threat_protection  = "DNS_TUNNELING"
  confidence_threshold   = "HIGH"
}

resource "aws_route53_resolver_firewall_rule" "dga" {
  count = var.enable_dns_firewall ? 1 : 0

  name                   = "${var.name}-dns-dga"
  firewall_rule_group_id = aws_route53_resolver_firewall_rule_group.this[0].id
  priority               = 110
  action                 = var.dns_firewall_action
  block_response         = var.dns_firewall_action == "BLOCK" ? "NODATA" : null
  dns_threat_protection  = "DGA"
  confidence_threshold   = "HIGH"
}

# AWS managed threat lists (AWSManagedDomainsMalwareDomainList, ...AggregateThreatList,
# ...BotnetCommandandControl). Their ids are per Region: list them with
# `aws route53resolver list-firewall-domain-lists --query "FirewallDomainLists[?ManagedOwnerName=='Route 53 Resolver DNS Firewall']"`.
resource "aws_route53_resolver_firewall_rule" "managed" {
  for_each = var.enable_dns_firewall ? { for i, id in var.dns_firewall_managed_domain_list_ids : id => i } : {}

  name                    = "${var.name}-managed-${each.value}"
  firewall_rule_group_id  = aws_route53_resolver_firewall_rule_group.this[0].id
  priority                = 200 + each.value * 10
  action                  = var.dns_firewall_action
  block_response          = var.dns_firewall_action == "BLOCK" ? "NODATA" : null
  firewall_domain_list_id = each.key
}

resource "aws_route53_resolver_firewall_rule_group_association" "this" {
  count = var.enable_dns_firewall ? 1 : 0

  name                   = "${var.name}-dns-firewall"
  firewall_rule_group_id = aws_route53_resolver_firewall_rule_group.this[0].id
  vpc_id                 = aws_vpc.this.id
  priority               = 101
  mutation_protection    = "ENABLED"
  tags                   = local.tags
}

# Keep resolving if the firewall itself fails (availability first; the alarm is the query log).
resource "aws_route53_resolver_firewall_config" "this" {
  count = var.enable_dns_firewall ? 1 : 0

  resource_id        = aws_vpc.this.id
  firewall_fail_open = "ENABLED"
}

resource "aws_cloudwatch_log_group" "dns_queries" {
  count = var.enable_dns_firewall ? 1 : 0

  name              = "/ziyaratech/${var.name}/dns-queries"
  retention_in_days = var.dns_query_log_retention_days
  tags              = local.tags
}

resource "aws_route53_resolver_query_log_config" "this" {
  count = var.enable_dns_firewall ? 1 : 0

  name            = "${var.name}-dns-queries"
  destination_arn = aws_cloudwatch_log_group.dns_queries[0].arn
  tags            = local.tags
}

resource "aws_route53_resolver_query_log_config_association" "this" {
  count = var.enable_dns_firewall ? 1 : 0

  resolver_query_log_config_id = aws_route53_resolver_query_log_config.this[0].id
  resource_id                  = aws_vpc.this.id
}
