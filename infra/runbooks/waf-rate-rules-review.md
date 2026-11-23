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

## SIA-07 (019 audit): make the rules edge-aware first, then block

The forwarded-IP rules only trust `X-Forwarded-For` on requests carrying the Vercel edge token. Until the
Terraform jobs know the token, the WAF stays header-blind and the review above measures the wrong key.

1. Measure the edge proof on the API log group (24 h, Logs Insights on `/ziyaratech/production/api`):

   ```
   filter event = "http.request.completed"
   | stats count(*) as n by edge_proof
   ```

   If `absent` dominates, set `EDGE_PROXY_TOKEN` on BOTH Vercel projects (dashboard + marketplace) to the
   `EDGE_PROXY_TOKEN` value of `zt/production/app` and redeploy them (`edge-proxy-token-rollout.md`).
   Goal: `valid` on >= 95 % of proxied requests.
2. Apply the bootstrap change (the plan role may read `zt/production/edge-proxy-token`, nothing else of the app)
   and the platform apply that creates that secret container.
3. Copy the token into the WAF-only secret without printing it:

   ```powershell
   $v = (aws secretsmanager get-secret-value --region eu-central-1 --secret-id zt/production/app --query SecretString --output text | ConvertFrom-Json).EDGE_PROXY_TOKEN
   aws secretsmanager put-secret-value --region eu-central-1 --secret-id zt/production/edge-proxy-token --secret-string $v | Out-Null
   Remove-Variable v
   ```

4. Set the GitHub repository variable `WAF_EDGE_TOKEN_FROM_SECRET = true`. The plan, preview and apply jobs
   then run `infra/scripts/edge-token-tfvar.sh`, which exports `TF_VAR_edge_proxy_token` (masked). The next
   plan shows the rate rules becoming edge-aware; apply it.
5. Then run the 14-day review above and flip `rate-auth-source-ip` and `rate-auth` first
   (`waf_rate_rules_block_only`), then Socket.IO, then public.
