# Terraform apply log (019 audit SIA-04, step 4)

One row per `terraform apply` against a real account, newest first. Record it right after the apply, in the
same pull request or commit as any tfvars change it needed. Never paste plan output that contains values
(endpoints, tokens, addresses): the summary line and resource addresses are enough.

| Date (UTC) | Environment / root | Plan summary (`Plan: a to add, c to change, d to destroy`) | Notable resources | Who applied / who reviewed | Run or session | Post-apply checks |
|---|---|---|---|---|---|---|
| 2026-11-24 08:29 | production platform | `0 to add, 1 to change, 0 to destroy` | `module.github_deploy.aws_iam_role_policy.deploy` + `inspector2:ListCoverage`/`ListFindings`: Inspector enhanced scanning (enabled 07:26 by SIA-12) made the deploy image-scan gate fail closed (run 45352273984, AccessDenied; nothing rolled out) | Operator session (MFA), reviewed in-session | local operator session | post-apply plan: No changes |
| 2026-11-24 07:22 | bootstrap (`infra/terraform/bootstrap`, local state; backup `terraform.tfstate.backup-before-sia019-20261124`) | `1 to add, 1 to change, 0 to destroy` | `aws_iam_role_policy.operator_guardrails` (SIA-12); `tf_plan_managed_secret` may read `zt/production/edge-proxy-token-*` (SIA-07) | Operator session (MFA), reviewed in-session | local operator session | `aws iam list-role-policies --role-name zt-production-operator` → `deny-log-unmask`, `guardrails` |
| 2026-11-24 07:26–07:34 | production platform (`environments/production`, S3 state) | Reviewed plan `124 to add, 19 to change, 3 to destroy`; first apply stopped at one error (WAF IP set description: AWS rejects parentheses) after 122 created / 18 changed / 3 destroyed; fixed (`modules/waf`), plus a perpetual no-op diff on `aws_db_parameter_group.this` removed (`modules/rds`: `track_utility = "0"`, `force_ssl` `pending-reboot`, the values AWS stores); second plan `2 to add, 1 to change, 0 to destroy` applied. Post-apply `plan -detailed-exitcode`: **No changes**. | The 3 destroys = superseded Terraform-owned task-definition revisions (api:61, worker, migrate); services run deploy-registered revisions (api:74, worker:69, image `91f443a1`) and ignore `task_definition`. 019: paging topic + EventBridge rule, GuardDuty Runtime Monitoring, Security Hub FSBP, Config recorder, Inspector ECR, WAF SQLi/Linux/anonymous-IP (Count) + manual block IP set + webhook monitor, data NACL + data ACCEPT flow logs, DNS Firewall (ALERT) + query log, ALB host rule + 404 default, 90-day logs, API version-purge restriction, bastion patch association. Stage 6: isolated vault + copy, uploads backup, restore testing, P1 alarms, canary, cost tags, budget/anomaly recipients. Paging subscribes `alert_emails` (code change, so CI applies keep it). `multi_az` unchanged (false). | Operator session (zt-production-operator, MFA), reviewed in-session by Claude Code at the owner's request | local operator session | `post-apply-live-checks.sh` all 019 sections as expected (see below); `/api/v1/health/ready` 200 immediately after; raw ELB host 404 |

Rules:
- Applies come from a reviewed plan only (`terraform.yml` dispatch, or the operator session in
  `infra/scripts/operator-session.*`). Keep `multi_az = false` (accepted risk V-1).
- `destroy` > 0 on a data resource (RDS, S3 documents, backup vault, KMS key) stops the apply: re-plan and
  get a second review.
- The nightly drift job (`terraform.yml` schedule) opens an issue "Terraform drift: production" when the live
  account and the code diverge; an apply that closes drift references that issue here.
