# EDGE_PROXY_TOKEN rollout (perf/cost audit 2026-11-03, Phase 1)

**Why:** REST traffic reaches the API through Vercel's `/api` rewrite, so the API, the WAF and the app throttlers see ~8 Vercel egress IPs instead of users
(`client_ip` 13.x Mumbai in the API logs). The code for per-user addresses already exists on both sides; production just has no token.
Pairs with `Ziyarati-font/vercel.json` (`regions: ["fra1"]`) which puts the proxy in the API's region (removes the bom1 <-> eu-central-1 hop).

**State before:** `TRUST_PROXY_HOPS=1` set; `EDGE_PROXY_TOKEN` absent from `zt/production/app` and from `app_secret_keys`; WAF `edge_proxy_token = null`
(live ACL has no `rate-public-source-ip`); rate rules `Count` (`waf_rate_rules_block = false`) — keep them Count in this phase.

**Order matters.** Every step is safe on its own: the API ignores the header until it is configured, and a listed-but-missing secret key stops every task.

1. **Generate** a token (>= 32 chars, never printed to logs or chat):
   `$t = -join ((48..57)+(65..90)+(97..122) | Get-Random -Count 48 | % {[char]$_})`
2. **Store it** in the app secret (read-modify-write of the JSON; do not echo the secret):
   read `zt/production/app`, add `EDGE_PROXY_TOKEN`, `aws secretsmanager put-secret-value` the merged JSON. Verify only the *key names*.
   Rollback: `aws secretsmanager put-secret-value --secret-id zt/production/app --version-stage` back to `AWSPREVIOUS` (`update-secret-version-stage`).
3. **Terraform** (`infra/terraform/environments/production`):
   - uncomment `"EDGE_PROXY_TOKEN",` in `app_secret_keys` (terraform.tfvars, "RL-01 FLIP");
   - `$env:TF_VAR_edge_proxy_token` = the secret value; `-var account_id=270370109141`;
   - the live task definitions carry env drift (EMAIL_PROVIDER, AUTH_REGISTER_OWNER_ENDPOINT_CEILING, Tap secrets): run `terraform plan` first and apply only
     with `-target` for the WAF module and the secret list, or reconcile the drift deliberately — never accept a plan that silently replaces both task definitions.
4. **Vercel** (dashboard, Production env): add `EDGE_PROXY_TOKEN` = the same value (server-only, NOT `NEXT_PUBLIC_`), then redeploy. `vercel.json` (`fra1`) ships with that deploy.
5. **Order of 3 and 4:** API/WAF first (they ignore a missing header), Vercel last (it starts sending the header on the redeploy).

**Verify (read-only):**
- API logs (Logs Insights on `/ziyaratech/production/api`): `stats count(*) by client_ip` over 15 min — expect real client addresses, not 13.232/13.206/13.233.x.
- WAF: new `rate-public-source-ip` (and the edge-aware `rate-auth*`/flood variants) appear with `CountedRequests`; nothing `Blocked` by rate rules.
- Latency: `/api/v1/auth/me` and `unread-count` p50 from the API log stay <= previous; browser round trip drops ~100 ms+ (X-Vercel-Id region `fra1`).
- No `ai:error UNAUTHORIZED` on the AI WebSocket (it does not use the rewrite).

**Rollback:** remove the Vercel env var and redeploy (API/WAF fall back to Vercel-IP behaviour automatically); the secret key and WAF rules can stay.

**Not in this phase:** flipping `waf_rate_rules_block` to `true` (Phase 2, after 7 days of `CountedRequests` data).
