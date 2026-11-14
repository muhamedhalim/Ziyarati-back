# WAF rate rules: 14-day review before blocking (P1-9 / SEC-04)

The six rate rules of web ACL `zt-production-api` run in COUNT mode. Flip `waf_rate_rules_block = true`
in `environments/production/terraform.tfvars` only when this review is clean. Read-only throughout.

1. Counted requests per rule, last 14 days (CloudWatch Logs Insights on `aws-waf-logs-zt-production`):

   ```
   filter action = "COUNT"
   | stats count(*) as counted by terminatingRuleId, httpRequest.uri
   | sort counted desc
   | limit 50
   ```

2. For every URI in the result decide: scanner noise (fine) or a real route, webhook or Vercel egress
   address (not fine: tune the rule or exempt the route first).
3. Record the review (date, reviewer, result) next to this file, then change the variable and use the
   gated `terraform.yml` apply.
4. After the flip watch `BlockedRequests` per rule for 7 days; rollback is setting the variable back to `false`.
