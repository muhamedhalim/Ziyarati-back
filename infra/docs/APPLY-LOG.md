# Terraform apply log (019 audit SIA-04, step 4)

One row per `terraform apply` against a real account, newest first. Record it right after the apply, in the
same pull request or commit as any tfvars change it needed. Never paste plan output that contains values
(endpoints, tokens, addresses): the summary line and resource addresses are enough.

| Date (UTC) | Environment / root | Plan summary (`Plan: a to add, c to change, d to destroy`) | Notable resources | Who applied / who reviewed | Run or session | Post-apply checks |
|---|---|---|---|---|---|---|
| _pending_ | bootstrap | | operator guardrails (SIA-12); plan role may read `zt/<env>/edge-proxy-token-*` (SIA-07) | | | `aws iam list-role-policies --role-name zt-production-operator` shows `guardrails` |
| _pending_ | production platform | | the 019 set (paging, runtime monitoring, detection services, WAF groups in Count, data NACL, DNS Firewall in ALERT, ALB host rule, 90-day logs, version-purge restriction, bastion patching) plus the long-pending Stage 6 changes | | | `bash infra/scripts/post-apply-live-checks.sh` (the SIA-* sections); readiness green straight after |

Rules:
- Applies come from a reviewed plan only (`terraform.yml` dispatch, or the operator session in
  `infra/scripts/operator-session.*`). Keep `multi_az = false` (accepted risk V-1).
- `destroy` > 0 on a data resource (RDS, S3 documents, backup vault, KMS key) stops the apply: re-plan and
  get a second review.
- The nightly drift job (`terraform.yml` schedule) opens an issue "Terraform drift: production" when the live
  account and the code diverge; an apply that closes drift references that issue here.
