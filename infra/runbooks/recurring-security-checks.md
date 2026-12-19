# Recurring security checks (T-402)

Owner: the named security owner in `compliance/production-gate.yaml`. Record each run (date, who, result) in `infra/runbooks/security-check-log.md` (create it on the first run; `docs/security/` was archived on 2026-12-19).
Every command below is read-only unless it says otherwise. Production is only ever read from here.

## Automated (no action unless a check goes red)

| Check | Where | Cadence |
|---|---|---|
| CodeQL, Trivy (IaC + image), full-history gitleaks, SBOM | `.github/workflows/security-scan.yml` | every PR, push to master, Mondays 04:17 UTC |
| Workflow pinning / permissions / image digest | `scripts/ci/check-workflow-security.sh` (job `static`) | every PR |
| Dependency advisories | `scripts/check-npm-audit.js` (both repos) + Dependabot | every PR, weekly |
| Tracked credentials | `scripts/ci/check-tracked-secrets.sh` | every PR |

A red scan blocks the merge. A Trivy/CodeQL exception needs a written reason in `.trivyignore` or the code-scanning dismissal.

## Monthly: restore test (first Monday)

Restore the latest RDS recovery point to a **new** instance (never over production), run `node dist/src/migrate.js` status and the
schema-guard readiness check against it, record RTO, then delete the test instance.
Staging is the right place: `bash infra/scripts/staging-power.sh start`, restore there, `stop` afterwards.

## Quarterly

1. **Secret rotation** per `infra/runbooks/secret-rotation.md` (JWT, metrics/edge tokens, Valkey token, DB URL; Tap/OpenAI/Meta per provider).
2. **Access review**: IAM users/roles and access keys (`aws iam list-users`, `list-access-keys`, `get-credential-report`), GitHub collaborators
   and deploy keys, Vercel members, Tap/Meta/OpenAI dashboard members. Remove anyone who no longer needs access.
3. **Alert-delivery test**: publish a test message to each SNS alert topic and confirm it arrives on **both** channels; repeat after any monitoring change.
4. **Staging cost check**: Billing → confirm the `Environment` cost-allocation tag is active and `zt-staging-monthly` shows real spend.

## Annual

External or Strix-based penetration test against staging (web app + API, two tenants), plus a tabletop of `infra/docs/INCIDENT-RESPONSE.md`.

## After any infrastructure change

`terraform plan` must be clean for the environment; re-run the read-only live checks (rule count, vault lock date, key age, Multi-AZ, WAF actions).

## NPHIES surface triggers (spec 020, T194, R-26)

A change to the NPHIES surface needs a **threat-model delta plus a targeted pentest** (Strix against staging, two tenants) before it reaches a clinic:

| Trigger | Required |
|---|---|
| a new NPHIES transaction type (a new event code or builder) | threat-model delta + targeted pentest |
| an IG version change (the contract baseline `nphies-contract.v2_7.ts`) | threat-model delta + targeted pentest |
| a transport change (gateway, mTLS, egress path, certificate handling) | threat-model delta + targeted pentest |

Scope of the pentest: tenant isolation (IDOR on messages, evidence, quarantine), mass assignment (`tenantId`, `production_enabled`, credential state), evidence access (`nphies.evidence.read`), the poll-response parser (untrusted input), support diagnostics leakage, and the production enable and disable routes.
