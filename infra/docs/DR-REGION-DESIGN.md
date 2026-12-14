# Disaster-recovery Region design (exactly one secondary Region)

| | |
|---|---|
| **Date** | 2026-12-14 (specs/023 round 4, §5) |
| **Owner decision** | Use **one** DR Region only. No multi-Region design |
| **Status** | **Design only. Not provisioned.** Provisioning waits for two written approvals: (1) which Region, (2) the data-residency / legal decision that health data may be copied there (Decision D-1, open since 2026-10-08) |
| **Code already present** | `modules/backup`: DR KMS key + DR vault + copy rule behind `dr_backup_region` (empty = off); one `aws.dr` provider; the production root now refuses a DR Region equal to the primary or not shaped like a Region code |
| **Not a compliance claim** | Nothing here says a transfer is lawful. See DATA-RESIDENCY.md Parts B–F |

## 1. Residency and compliance constraints

- Primary is `eu-central-1` (Frankfurt): already **outside the Kingdom** (D-1 is a technical allow-list entry; whether
  health data may be hosted there is unanswered, DATA-RESIDENCY.md L1/L2).
- A DR Region adds a **second** transfer of patient data (backups contain everything: patient identifiers,
  clinical notes, documents metadata, payments). PDPL conditions transfers; health-sector rules may require
  in-Kingdom hosting. **No patient data is copied to another Region until counsel approves the Region in writing.**
- Copies stay encrypted with a customer-managed key in the DR Region; field-encrypted identifiers stay
  double-encrypted (§4).

## 2. Region candidates (counsel and owner decide)

| Candidate | For | Against |
|---|---|---|
| **AWS Saudi Arabia Region** (announced; AWS says on track for 2026 — **not GA, no published code as of 2026-12-14**) | In-Kingdom: the only candidate that *reduces* the transfer problem; long-term it should become the **primary**, not the DR | Not available; service list (AWS Backup, LAG vaults, restore testing) unknown at launch |
| **`eu-west-1` (Ireland)** or another EU Region | Same legal regime as the current primary (no new jurisdiction); every service used is available; cheap copy traffic | A second copy outside the Kingdom |
| `me-central-1` (UAE) / `me-south-1` (Bahrain) | Closer to users | Outside the Kingdom; the residency memory records reports of facility damage in the region — reliability not established; Bahrain needs opt-in |

**Recommendation for the decision:** if counsel accepts EU hosting at all (the primary depends on it), choose one EU
Region (`eu-west-1`) as the DR Region now, and plan to move the **primary** into the Saudi Region when it is GA, at
which point the DR Region is re-decided (still exactly one).

## 3. Strategy: backup and restore (pilot light without compute)

At this scale (one 50 GB database, a small bucket) a warm standby is not justified. The DR Region holds **copies
and keys only**; compute is rebuilt from code when needed.

| Asset | In the DR Region | How |
|---|---|---|
| RDS | Daily AWS Backup copy, kept 35 days, encrypted with the DR KMS key | Existing copy rule (`dr_backup_region`). Note: LAG vault copies **cannot** cross Regions for RDS, and PITR logs are not copied: RPO is the last daily copy |
| S3 uploads | Daily AWS Backup copy of the S3 recovery point (same copy rule), or S3 Cross-Region Replication later | AWS Backup copy first (one mechanism) |
| ECR images | Registry replication of the api/worker repositories | `aws_ecr_replication_configuration` (new, behind the same switch) |
| Secrets | Not replicated automatically: an offline, encrypted escrow of `zt/production/app` (and the Tap/Meta/OpenAI keys) held by the owner; DB/Redis URLs are recreated | Runbook step |
| KMS | DR data key (exists in code). **Plus a DR KEK** for field encryption: each data-encryption key is wrapped a second time with a KEK in the DR Region, so the restored database can be decrypted without `eu-central-1` | App change (new nullable column + boot fallback) — not built; needs its own spec |
| Networking | Nothing pre-built; a new VPC from the same `network` module at recovery time | Terraform |
| Terraform state | A separate state key for the DR environment; the state bucket itself is in `eu-central-1` → keep an encrypted copy of the bootstrap/state outside the Region (owner) | Runbook |
| DNS | Public DNS is outside Terraform (Vercel/registrar): repoint `api.` at the DR ALB | Owner |
| Frontend | Vercel (fra1): rebuild with the new `BACKEND_ORIGIN` | Owner |

## 4. Recovery sequence (Region lost)

1. Declare: AWS Health confirms a Region-wide event; the owner decides to fail over (do not fail over for an AZ
   event — Multi-AZ covers that).
2. Bootstrap the DR environment root (new state key, `approved_regions` = DR Region, region gate) from the same
   modules; ECR images already replicated.
3. Restore the newest RDS copy from the DR vault into the new VPC (Single-AZ first; Multi-AZ later).
4. Restore S3 from the DR copy into the new bucket.
5. Recreate secrets from escrow; field encryption uses the DR KEK (§3).
6. Run migrations check (`migrate.js show`, expect nothing pending), start api/worker, smoke tests.
7. Repoint DNS; rebuild the frontend; tell clinics; reconcile Tap/ZATCA/WhatsApp for the lost window.

| Target | Value |
|---|---|
| RPO | ≤ 24 h (daily copy; no PITR across Regions) |
| RTO | 24–48 h, rehearsed (one tabletop + one rebuild into a sandbox account/Region with synthetic data) |

## 5. Cost (per month) [ESTIMATE]

| Item | Estimate |
|---|---|
| RDS snapshot copies (35 × incremental, ~50 GB base) | ≈ $2–6 |
| Cross-Region copy transfer (~$0.02/GB, incremental) | ≈ $1–3 |
| S3 copy | < $1 at today's size |
| DR KMS key (+ DR KEK) | $1–2 |
| ECR replication storage | < $1 |
| **Total** | **≈ $5–15** |
No compute runs in the DR Region until a disaster.

## 6. Limitations

- RPO is a day, not minutes; payments, invoices and messages in that window need reconciliation.
- The isolated (LAG) vault stays in `eu-central-1` only (AWS limitation for RDS).
- Same account: an account-level compromise affects both Regions (V-4 accepted).
- Field-encryption DR KEK is not built yet: **without it, a DR restore cannot decrypt patient identifiers.**

## 7. Steps after approval (each its own reviewed change)

1. Record D-1 (Region + legal basis) in DATA-RESIDENCY.md and add the Region to the DR allow-list.
2. `dr_backup_region = "<approved>"` → plan must show only `+` DR key, DR vault, and `~` the backup plan (copy
   actions); guard passes; owner applies.
3. ECR replication; DR KEK spec; secrets escrow; DR environment root; rehearsal.
