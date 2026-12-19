# ZiyaraTech AWS infrastructure

The backend runs on AWS in `eu-central-1`: ECS Fargate, RDS PostgreSQL 17, ElastiCache Valkey, S3, SES, Secrets Manager and KMS, behind an ALB and WAF. The frontend is deployed separately on Vercel. Everything here is defined in Terraform.

**Documentation map:** [../docs/README.md](../docs/README.md#infrastructure-infradocs) lists every infrastructure document, the runbooks and the verification labels. Revised 2026-12-19.

| Folder | Contents |
|---|---|
| [terraform/](terraform/) | Infrastructure as code. Entry point: [terraform/README.md](terraform/README.md) (roots, modules, commands, on-demand staging guide). |
| [scripts/](scripts/) | Deploy, gate, power and verification scripts used by CI and operators, with offline tests in `scripts/tests/` |
| [runbooks/](runbooks/) | Operator procedures and dated drill records (index in [../docs/README.md](../docs/README.md#runbooks)) |
| [docs/](docs/) | Infrastructure reference: [ARCHITECTURE](docs/ARCHITECTURE.md), [SECURITY](docs/SECURITY.md), [DEPLOYMENT](docs/DEPLOYMENT.md), [TERRAFORM](docs/TERRAFORM.md), DR, data residency, and the record of applies ([APPLY-LOG](docs/APPLY-LOG.md)). Superseded reports are in [docs/archive/](docs/archive/). |

Some paths are fixed because tooling cites them. `docs/SECURITY.md` and `docs/DISASTER-RECOVERY.md` are named as evidence by `scripts/tests/production-gate.test.cjs`. `docs/ARCHITECTURE.md`, `docs/SECURITY.md` and `docs/DEPLOYMENT.md` are cited by the production tfvars, the workflows and the deploy scripts. `docs/DATA-CLASSIFICATION.md`, `docs/RETENTION-POLICY.md` and `docs/SUBPROCESSORS.md` hold tables that `compliance-docs.spec.ts` checks. Do not rename these files.

## Open decisions and gates

The decisions themselves, with their evidence, are recorded in [../docs/TECHNICAL_DECISIONS.md](../docs/TECHNICAL_DECISIONS.md).

| Item | State (2026-12-19) |
|---|---|
| D-1: region and data residency | `eu-central-1` is approved by the owner (TD-12). The legal approval of the hosting location is an open gate item: see [docs/DATA-RESIDENCY.md](docs/DATA-RESIDENCY.md) and `compliance/production-gate.yaml`. |
| DR region | Exactly one is planned; none is configured (`dr_backup_region = ""`, TD-15). See [docs/DR-REGION-DESIGN.md](docs/DR-REGION-DESIGN.md). |
| Staging | On demand, in the same AWS account as production (TD-16). See [docs/STAGING-ON-DEMAND.md](docs/STAGING-ON-DEMAND.md). |
| AWS Organizations and SCPs | The SCPs are written and tested, but **not applied**: the account is not in an Organization. See [runbooks/org-guardrails-rollout.md](runbooks/org-guardrails-rollout.md). |
| Tap recurring and booking payments | Off in the production tfvars (TD-11). Follow [runbooks/tap-payments-rollout.md](runbooks/tap-payments-rollout.md) before you enable them. |
