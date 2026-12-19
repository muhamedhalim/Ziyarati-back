# WAF enforcement verification, 2026-11-24 (production, `zt-production-api`)

The owner asked for Block now, without the 14-day Count period. Applied at 10:11 and 10:17 UTC from reviewed plans
(`infra/docs/APPLY-LOG.md`). Each post-apply plan showed no changes. Web ACL capacity before the change: 1,430 WCU,
under the 1,500 WCU surcharge threshold. Bot Control is still off: it is a paid add-on and was not requested.

## Evidence used for the decision (Count period)

| Rule | CloudWatch `CountedRequests` | Decision |
|---|---|---|
| `rate-auth`, `rate-auth-source-ip`, `rate-public`, `rate-socketio`, `rate-global-forwarded`, `rate-source-ip-flood` | 0 in 7 days | see the rate rules below |
| `aws-sqli`, `aws-linux` | 0 since 2026-11-24 07:26 | **Block** |
| `aws-anonymous-ip` | 36 in 24 h, **all `HostingProviderIPList`** (scanners on the raw IP; a few cloud callers on `/api/v1/public`, `/auth`, `/health`). `AnonymousIPList`: 0 | proxy list **Block**, hosting list **Count** |
| `rate-webhook-monitor` | 0 | **never Block** (a provider retry storm must not lose events); alarm only |

## What is enforced now

| Rule | Action | Keyed on / scope |
|---|---|---|
| `manual-block-ip` | Block | empty IP set, for incident response |
| `aws-ip-reputation`, `aws-known-bad-inputs`, `aws-common` | Block (unchanged since 2026-11-12) | `SizeRestrictions_BODY` and `NoUserAgent_HEADER` stay Count |
| `aws-sqli`, `aws-linux` | **Block** | Scoped out: webhooks and **multipart/form-data uploads** (see the false positive below) |
| `aws-anonymous-ip` | **Block** for `AnonymousIPList` (VPN, Tor, proxies); `HostingProviderIPList` always **Count** | Scoped out: webhooks and `/api/v1/integrations/` |
| `rate-auth` (100 per 5 min), `rate-public` (300), `rate-global-forwarded` (3,000) | **Block** | The client address the Vercel proxy forwards: one bucket per real client |
| `rate-socketio` (600) | **Block** | Source address: browsers connect to Socket.IO directly |
| `rate-auth-source-ip`, `rate-public-source-ip`, `rate-source-ip-flood` | **Count** | Source address. For REST traffic this is Vercel's **shared** egress, so blocking would put every client in one bucket. They move to Block when the WAF becomes edge-aware (below). |
| `rate-webhook-monitor` | Count + alarm | webhooks |

**Why the WAF is not edge-aware yet (SIA-07).** The API has `EDGE_PROXY_TOKEN`. The WAF copy is now stored in
`zt/production/edge-proxy-token` (SHA-256 fingerprints of the two copies match; the value was never printed). But
**neither Vercel project sends it**: `edge_proof` was `absent` on 1,151 of 1,151 requests in 24 h (0 % valid;
`infra/scripts/edge-proof-report.sh`). An edge-aware WAF would trust forwarded addresses only with the token, so it
would treat all Vercel traffic as direct callers on one shared address. Order after the owner sets the Vercel
variable:
1. `edge-proof-report.sh` reaches at least 95 %.
2. Set the repository variable `WAF_EDGE_TOKEN_FROM_SECRET=true`.
3. Apply; the plan must show the header-aware rules.
4. Add `rate-auth-source-ip`, `rate-public-source-ip` and `rate-source-ip-flood` to `waf_rate_rules_block_only`.
5. Apply, then repeat the isolation test.

## Live tests after enforcement (10:13–10:20 UTC)

**Legitimate traffic (expected response, not blocked):**
- Readiness 200.
- Discovery `/public/discovery/specialties` 200, direct and through `www` and `book` (Vercel).
- `/public/plans` 200.
- Login with wrong credentials through Vercel: the app answers 401.
- Socket.IO polling handshake 200.
- Text upload to `/ai/training-files/upload`: the app answers 401 (after the multipart fix).
- Meta `POST /whatsapp/webhooks/events`, unsigned, with SQL, shell and `<script>` text in the message body: the app answers **401 "Invalid webhook signature"**. The WAF did not interfere.
- Meta verify GET: the app answers. Tap onboarding callback: the app answers 200.

**Simulated attacks (WAF 403, confirmed by `terminatingRuleId` in the WAF log):**

| Probe | Rule |
|---|---|
| SQLi in query (`' OR '1'='1 --`, `UNION SELECT`) | `aws-sqli` `SQLi_QUERYARGUMENTS` |
| SQLi in a JSON login body | `aws-sqli` `SQLi_BODY` |
| `/etc/shadow` in query | `aws-linux` `LFI_QUERYSTRING` |
| `; cat /proc/self/environ` | `aws-linux` / `aws-common` |
| `<script>` in query | `aws-common` `CrossSiteScripting_QUERYARGUMENTS` |

**Rate limiting with client isolation (`rate-auth`):**
- 140 requests to `/api/v1/auth/me` as client A (forwarded address `198.51.100.10`, a documentation range).
- Client A got **403 within 25 s**.
- Client B (`198.51.100.20`), from the **same source address**, still got the app's normal 401, and 200 on public routes.
- Real users through Vercel were unaffected.

**False positive found and fixed.** `SQLi_BODY` blocked a multipart text upload with SQL-like content (CSV imports
and AI training text can contain such words). Multipart requests are now scoped out of `aws-sqli` and `aws-linux`
(applied 10:17). Residual risk: a multipart body sent to a JSON route is parsed by the app, so SQL text sent that way
reaches DTO validation and parameterized queries (guarded by the R2-14 ratchet), not the WAF.

## Log review after activation (10:11–10:48 UTC)

21 blocked requests: all of them are the probes above, or scanner noise blocked by IP reputation and known-bad
inputs (`/.env`, `/developmentserver/metadatauploader`, raw-IP `/`). **No legitimate request was blocked.** Repeat
this review daily for a week:

```
aws logs filter-log-events --log-group-name aws-waf-logs-zt-production --filter-pattern '"BLOCK"' --start-time <ms>
```

Group the results by `terminatingRuleId` and URI. Any app route that belongs to a real user is a false positive.

## Rollback (one apply each; or set a single rule to Count in the console for an emergency)

| Group | Production tfvars change |
|---|---|
| SQLi + Linux | `waf_extended_rule_groups_block = false` |
| Anonymous-proxy list | `waf_anonymous_ip_block = false` |
| One rate rule | remove it from `waf_rate_rules_block_only` |
| All rate rules | `waf_rate_rules_block = false` |
| Everything managed | `waf_mode = "count"` (not recommended: it also releases the groups that have blocked since 2026-11-12) |
