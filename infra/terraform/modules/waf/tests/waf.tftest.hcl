mock_provider "aws" {
  source = "../../testing/aws"
}

variables {
  name        = "zt-test"
  alb_arn     = "arn:aws:elasticloadbalancing:me-central-1:123456789012:loadbalancer/app/zt-test/abc"
  kms_key_arn = "arn:aws:kms:me-central-1:123456789012:key/11111111-2222-3333-4444-555555555555"
  # Test-only value; real one comes from Secrets Manager via TF_VAR_edge_proxy_token.
  edge_proxy_token = "test-edge-token-0123456789abcdef0123456789"
}

# RL-02: every FORWARDED_IP rule must only trust X-Forwarded-For on requests
# carrying the edge header — otherwise a direct caller rotates the first entry.
run "forwarded_ip_rules_require_the_edge_header" {
  command = plan

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      strcontains(jsonencode(r.statement[0].rate_based_statement[0].scope_down_statement), "x-zt-edge-token")
      if length(r.statement[0].rate_based_statement) > 0 && try(r.statement[0].rate_based_statement[0].aggregate_key_type, "") == "FORWARDED_IP"
    ])
    error_message = "Every FORWARDED_IP rate rule must be scoped to requests carrying x-zt-edge-token"
  }

  assert {
    condition = length([
      for r in aws_wafv2_web_acl.this.rule : r.name
      if length(r.statement[0].rate_based_statement) > 0 && try(r.statement[0].rate_based_statement[0].aggregate_key_type, "") == "FORWARDED_IP"
    ]) == 3
    error_message = "Expected exactly the three forwarded-IP rules (auth, public, global) — the check above must not pass vacuously"
  }
}

# RL-02: the flood guard must follow the mode switch (it was hard-coded count).
run "flood_guard_blocks_in_block_mode" {
  command = plan

  variables {
    mode = "block"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      length(r.action[0].block) == 1
      if r.name == "rate-source-ip-flood" || r.name == "rate-public-source-ip"
    ])
    error_message = "mode=block must block on the flood guard and the direct-caller public rule"
  }
}

run "edge_token_must_be_long" {
  command = plan

  variables {
    edge_proxy_token = "short"
  }

  expect_failures = [var.edge_proxy_token]
}

# Rule 4 trusts X-Forwarded-For, which a direct caller forges; rule 4b keys on
# the TCP source and must therefore exist and follow the mode switch.
run "auth_is_rate_limited_by_unforgeable_source_ip" {
  command = plan

  assert {
    condition     = contains([for r in aws_wafv2_web_acl.this.rule : r.name], "rate-auth-source-ip")
    error_message = "A source-IP keyed /auth/ rate rule must exist"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      r.statement[0].rate_based_statement[0].aggregate_key_type == "IP"
      if r.name == "rate-auth-source-ip"
    ])
    error_message = "rate-auth-source-ip must aggregate on the real source IP"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      length(r.action[0].count) == 1 && length(r.action[0].block) == 0
      if r.name == "rate-auth-source-ip"
    ])
    error_message = "In count mode the new rule must only count"
  }
}

run "block_mode_blocks_the_source_ip_rule" {
  command = plan

  variables {
    mode = "block"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      length(r.action[0].block) == 1
      if r.name == "rate-auth-source-ip"
    ])
    error_message = "mode=block must block on the source-IP rule"
  }
}

# WAF logs carry request metadata: finite retention and the env CMK.
run "waf_logs_are_retained_and_encrypted" {
  command = plan

  assert {
    condition     = aws_cloudwatch_log_group.waf.retention_in_days > 0 && aws_cloudwatch_log_group.waf.kms_key_id == var.kms_key_arn
    error_message = "WAF log group needs a finite retention and the env CMK"
  }
}

# RL-02: until the token exists (null), every rule must behave exactly as the
# live, header-blind ACL — otherwise applying this module before the Vercel
# proxy sends the header would rate-limit all browsers on Vercel's few IPs.
run "token_unset_keeps_the_header_blind_rules" {
  command = plan

  variables {
    edge_proxy_token = null
    mode             = "block"
  }

  assert {
    condition     = !contains([for r in aws_wafv2_web_acl.this.rule : r.name], "rate-public-source-ip")
    error_message = "The direct-caller public rule must not exist without the edge token"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      !strcontains(jsonencode(r.statement), "x-zt-edge-token")
    ])
    error_message = "No rule may reference the edge header while the token is unset"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      r.statement[0].rate_based_statement[0].limit == 1500
      if r.name == "rate-auth-source-ip"
    ])
    error_message = "Without the token the source-IP auth limit must stay at the Vercel-safe 1500"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      length(r.action[0].count) == 1 && length(r.action[0].block) == 0
      if r.name == "rate-source-ip-flood"
    ])
    error_message = "Without the token the flood guard must stay COUNT even in block mode (Vercel IPs carry all REST)"
  }
}

# RL-02: evidence from 14 days of WAF logs — this sub-rule matched our own API
# routes; it must never block, in either mode.
run "no_user_agent_rule_is_pinned_to_count" {
  command = plan

  variables {
    mode = "block"
  }

  assert {
    condition = anytrue([
      for r in aws_wafv2_web_acl.this.rule :
      contains([for o in r.statement[0].managed_rule_group_statement[0].rule_action_override : o.name], "NoUserAgent_HEADER")
      if r.name == "aws-common"
    ])
    error_message = "NoUserAgent_HEADER must be overridden to COUNT"
  }
}

# RL-01: the edge token is a shared secret and must never reach the WAF log.
run "edge_token_header_is_redacted_from_waf_logs" {
  command = plan

  assert {
    condition = contains(
      [for f in aws_wafv2_web_acl_logging_configuration.this.redacted_fields : f.single_header[0].name],
      "x-zt-edge-token"
    )
    error_message = "x-zt-edge-token must be in the WAF log redacted_fields"
  }
}

# RL-02 (owner decision 2026-10-22): API-key clients on reputation-listed cloud
# addresses must not be blocked on the integration API — and only there.
run "ip_reputation_exempts_only_the_integration_api" {
  command = plan

  variables {
    mode = "block"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      r.statement[0].managed_rule_group_statement[0].scope_down_statement[0].not_statement[0].statement[0].byte_match_statement[0].search_string == "/api/v1/integrations/"
      if r.name == "aws-ip-reputation"
    ])
    error_message = "ip-reputation must exempt exactly /api/v1/integrations/"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      length(r.override_action[0].none) == 1
      if r.name == "aws-ip-reputation"
    ])
    error_message = "ip-reputation must still block everything else in block mode"
  }
}

# T-201: staged enforcement. Only the named rate rules block; everything else stays COUNT.
run "staged_block_enforces_only_the_named_rules" {
  command = plan

  variables {
    mode                  = "block"
    rate_rules_block      = true
    rate_rules_block_only = ["rate-auth", "rate-auth-source-ip"]
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      length(r.action[0].block) == 1
      if r.name == "rate-auth" || r.name == "rate-auth-source-ip"
    ])
    error_message = "The named rules must block"
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      length(r.action[0].count) == 1
      if startswith(r.name, "rate-") && r.name != "rate-auth" && r.name != "rate-auth-source-ip"
    ])
    error_message = "Rate rules that are not named must stay COUNT"
  }
}

run "staged_block_is_off_when_the_list_is_empty" {
  command = plan

  variables {
    mode                  = "block"
    rate_rules_block      = true
    rate_rules_block_only = []
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.this.rule :
      length(r.action[0].count) == 1
      if startswith(r.name, "rate-")
    ])
    error_message = "An empty list means no rate rule blocks"
  }
}

run "staged_block_rejects_an_unknown_rule_name" {
  command = plan

  variables {
    mode                  = "block"
    rate_rules_block_only = ["rate-nope"]
  }

  expect_failures = [var.rate_rules_block_only]
}

# SIA-13: extended coverage is off by default (nothing changes for an existing ACL).
run "sia13_extended_groups_off_by_default" {
  command = plan

  assert {
    condition     = length([for r in aws_wafv2_web_acl.this.rule : r.name if contains(["aws-sqli", "aws-linux", "aws-anonymous-ip", "manual-block-ip", "rate-webhook-monitor"], r.name)]) == 0
    error_message = "SIA-13 rules must not appear unless extended_rule_groups = true"
  }
}

run "sia13_extended_groups_start_in_count" {
  command = plan

  variables {
    mode                 = "block"
    extended_rule_groups = true
    alarm_topic_arn      = "arn:aws:sns:me-central-1:123456789012:alerts"
    enable_alarms        = true
  }

  assert {
    condition     = toset([for r in aws_wafv2_web_acl.this.rule : r.name if contains(["aws-sqli", "aws-linux", "aws-anonymous-ip", "manual-block-ip", "rate-webhook-monitor"], r.name)]) == toset(["aws-sqli", "aws-linux", "aws-anonymous-ip", "manual-block-ip", "rate-webhook-monitor"])
    error_message = "SIA-13: SQLi, Linux, anonymous-IP, manual block and webhook monitor rules expected"
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : length(r.override_action[0].count) == 1 if contains(["aws-sqli", "aws-linux", "aws-anonymous-ip"], r.name)])
    error_message = "SIA-13: the new managed groups must start in COUNT even with mode = block"
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : strcontains(jsonencode(r.statement[0].managed_rule_group_statement[0].scope_down_statement), "/api/v1/payments/webhooks/") if contains(["aws-sqli", "aws-linux"], r.name)])
    error_message = "SIA-13: webhooks must be scoped out of the signature groups"
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : length(r.action[0].count) == 1 if r.name == "rate-webhook-monitor"])
    error_message = "SIA-13: the webhook monitor counts, never blocks"
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : length(r.action[0].block) == 1 && r.priority < 10 if r.name == "manual-block-ip"])
    error_message = "SIA-13: the manual block list must block and run first"
  }

  assert {
    condition     = length(aws_wafv2_ip_set.manual_block) == 1 && length(aws_cloudwatch_metric_alarm.webhook_flood) == 1
    error_message = "SIA-13: IP set and webhook flood alarm expected"
  }
}

run "sia13_enforcement_needs_its_own_flag_and_block_mode" {
  command = plan

  variables {
    mode                       = "block"
    extended_rule_groups       = true
    extended_rule_groups_block = true
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : length(r.override_action[0].none) == 1 if contains(["aws-sqli", "aws-linux"], r.name)])
    error_message = "SIA-13: extended_rule_groups_block + block mode must enforce SQLi and Linux"
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : length(r.override_action[0].count) == 1 if r.name == "aws-anonymous-ip"])
    error_message = "SIA-13: anonymous-IP stays COUNT (REST arrives from Vercel hosting egress)"
  }
}

# 2026-11-24: the anonymous-proxy list blocks; the hosting-provider list never does (Vercel, partners).
run "anonymous_proxy_blocks_hosting_stays_count" {
  command = plan

  variables {
    mode                       = "block"
    extended_rule_groups       = true
    extended_rule_groups_block = true
    anonymous_ip_block         = true
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : length(r.override_action[0].none) == 1 if contains(["aws-sqli", "aws-linux", "aws-anonymous-ip"], r.name)])
    error_message = "SQLi, Linux and the anonymous-IP group must enforce"
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : anytrue([for o in r.statement[0].managed_rule_group_statement[0].rule_action_override : o.name == "HostingProviderIPList" && length(o.action_to_use[0].count) == 1]) if r.name == "aws-anonymous-ip"])
    error_message = "HostingProviderIPList must stay COUNT"
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : strcontains(jsonencode(r.statement[0].managed_rule_group_statement[0].scope_down_statement), "/api/v1/whatsapp/webhooks/") && strcontains(jsonencode(r.statement[0].managed_rule_group_statement[0].scope_down_statement), "/api/v1/integrations/") if r.name == "aws-anonymous-ip"])
    error_message = "webhooks and the integration API must be scoped out of the anonymous-IP group"
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : length(r.action[0].count) == 1 if r.name == "rate-webhook-monitor"])
    error_message = "the webhook monitor still never blocks"
  }
}

run "anonymous_ip_flag_is_inert_in_count_mode" {
  command = plan

  variables {
    mode                 = "count"
    extended_rule_groups = true
    anonymous_ip_block   = true
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : length(r.override_action[0].count) == 1 if r.name == "aws-anonymous-ip"])
    error_message = "with mode = count the anonymous-IP group must count"
  }
}

run "multipart_uploads_are_scoped_out_of_sqli_and_linux" {
  command = plan

  variables {
    mode                       = "block"
    extended_rule_groups       = true
    extended_rule_groups_block = true
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.this.rule : strcontains(jsonencode(r.statement[0].managed_rule_group_statement[0].scope_down_statement), "multipart/form-data") if contains(["aws-sqli", "aws-linux"], r.name)])
    error_message = "multipart uploads must be scoped out of the SQLi and Linux groups (SQLi_BODY false positive on text uploads)"
  }
}
