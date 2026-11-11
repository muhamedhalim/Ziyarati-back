# Phase 1 operator steps (audit 2026-11-09)

Code for T-102, T-105, T-106 and T-108 is on branch `security/phase1-hardening` (backend) and `security/phase1-workflows` (frontend). Nothing here is applied. Merge via PR, then run the steps below in order. Run AWS commands in PowerShell with `--region eu-central-1`.

## What the branches change

| Task | Change | Effect when merged |
|---|---|---|
| T-102 | Prose in 4 Terraform descriptions reworded so `region-gate.sh static` passes; `PutBucketEncryption` and `PutObjectLockConfiguration` added to the `s3-bucket-exposure-or-purge` rule | Terraform CI stops failing on comments; no AWS change until applied |
| T-106 | Every third-party action pinned to a commit SHA (tag kept as comment); `permissions: contents: read` added to `ai-audit.yml` and `frontend-ci.yml`; `id-token: write` moved from the top of `terraform.yml` to the `plan`, `preview`, `apply` jobs | Workflows behave the same; `static` job no longer can mint OIDC tokens |
| T-108 | `EncryptionService` accepts `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` (decrypt-only) and exposes `isDecryptableWithCurrentKey()` | Nothing changes until the variable is set |
| T-105 | No code change needed: `restrict_api_version_purge` and the worker policy already exist | Flip is an operator step (below) |

## Order

1. **T-004 first** (branch protection, environment reviewers). Then merge both branches by PR.
2. **T-102 apply** through `terraform.yml` (`infra-production` environment), `-target` groups in this order: monitoring metric filters, security EventBridge rules (`enable_security_event_rules`, `enable_security_log_alarms` in `terraform.tfvars`), SNS subscriptions, log data-protection, then the ECS task-definition drift (review that diff line by line; it carries the MFA and Tap env changes). Success: `terraform plan` shows no changes; `aws events list-rules --query "Rules[?contains(Name,'-sec-')].Name"` lists the security rules. Trigger a harmless event (tag a KMS key) and note when the mail arrives.
3. **T-103**: add a second alert channel to both SNS topics, confirm every subscription is `Confirmed`, enable Security Hub, lower the GuardDuty alert threshold.
4. **T-104** (needs T-101 Organization): isolated backup account, cross-account copy, compliance-mode vault lock, Object Lock on the CloudTrail bucket, add the uploads bucket to the backup selection.
5. **T-105 flip**, only after step 4 has the uploads bucket backed up and the worker image with `StoragePurgeProcessor` is deployed (see `infra/docs/STORAGE-PURGE-ROLLOUT.md` steps 1-4): set `restrict_api_version_purge = true`, plan (expect exactly one change: the API role inline policy), apply. Check: `aws iam get-role-policy --role-name zt-production-api-task --policy-name <storage-email policy name>` has no `DeleteObjectVersion`.
6. **T-101**: Identity Center, SSO roles, then delete the `ziyarati-terraform` access key. Do this after every rotation in T-001/T-003 has finished with the old key.
7. **T-107**: walk `mfa-readiness-checklist.md`, then set the three `MFA_*` variables in tfvars one tier at a time.

## CREDENTIALS_ENCRYPTION_KEY rotation (now possible, still manual)

1. Put the current key into `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` and a new random 32-byte key into `CREDENTIALS_ENCRYPTION_KEY` in `zt/production/app` (never print them). Redeploy api and worker. Reads of old rows keep working; new writes use the new key.
2. **Re-encrypt every stored row, then remove `..._PREVIOUS`.** The re-encrypt script (`scripts/reencrypt-credentials.ts`) is NOT written yet: it needs an inventory of every column that holds `enc:v1:` values (MFA secrets, integration credentials, WhatsApp tokens, webhook secrets). Do not drop the previous key until that script has run, or those rows become unreadable.

## Still open in Phase 1

- JWT dual-secret verification window (needs a change in `jwt.strategy.ts`, `ws-auth.service.ts`, guest session and unsubscribe token services). Until then a JWT rotation signs everyone out.
- T-106 remainder: restrict the `tf-plan` role trust (`infra/terraform/bootstrap/main.tf`), compare the full plan hash, scan images on the rollback path, replace the frontend's `ZIYARATI_BACK_CHECKOUT_TOKEN` with a read-only fine-grained token.
