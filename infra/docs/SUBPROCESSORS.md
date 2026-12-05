# Subprocessors and third parties

Residency plan section 18. **An inventory, not evidence.** No DPA, SCC, transfer risk assessment, subprocessor list or breach-process document for any provider is held in this repository, and nothing here says one exists. Region and retention are `VC` (needs vendor confirmation) until a written vendor answer is recorded.

The table below is **generated** from `src/modules/data-governance/subprocessor-register.ts`. Edit the register, then run:

```bash
UPDATE_COMPLIANCE_DOCS=1 npx jest compliance-docs
```

`subprocessor-egress.spec.ts` ties the register to the code: a hostname literal, an outbound-call file or a vendor SDK dependency that is not accounted for fails the build, so a new processor cannot be added without being written down.

<!-- BEGIN GENERATED: subprocessors -->
| Id | Processor | State | Data classes | Health data | Flows | Region | Retention | Ziyarati-side control | Evidence still to obtain |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `openai` | OpenAI | active | D2, D4 | yes | F8, F9, F10 | VC | VC (zero-retention option not evidenced) | AI minimiser (names/phones/emails tokenised; IDs, cards, DOB removed); vision off by default | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `meta-whatsapp` | Meta (WhatsApp Business Cloud API) | active | D2 | no | F11, F12 | VC (local storage option does not list Saudi Arabia - OV) | VC | WhatsApp content policy at both send seams; marketing needs recorded opt-in | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `tap` | Tap Payments | active | D2, D5 | no | F13 | VC | VC | No card number or CVV ever enters this system; hosted payment page only | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `geoapify` | Geoapify (address search and reverse geocoding) | active | D1 | no | - | VC | VC | Server-side proxy only (key never reaches the browser); sends just the typed query text or a clinic-picked coordinate - no tenant, user or patient identifier; per-clinic rate limit; branch managers only | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `unifonic` | Unifonic (SMS) | planned | D2 | no | - | VC | VC | Only the destination number and a CST-registered template text (a 6-digit code, no health terms, no clinic or appointment detail); Saudi destinations only (SMS_ALLOWED_COUNTRY_CODES); per-number, per-client and platform-wide send limits; off unless PATIENT_OTP_ENABLED and SMS_PROVIDER=unifonic | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `resend` | Resend | legacy | D2 | no | F14 | VC | VC | Replaced by Amazon SES; the app no longer connects. Account/API-key deletion evidence still required | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `aws` | Amazon Web Services | active | D2, D3, D4, D5, D6, D7, D8 | yes | F5, F6, F7, F14, F15, F16, F17 | eu-central-1 (Frankfurt), approved by the owner on 2026-10-08 (D-1); no KSA Region exists. Legal basis for hosting health data outside the Kingdom is NOT recorded - L1/L2 | Configured by us: database backups and point-in-time recovery 35 days, the isolated backup vault copy keeps the same 35 days; clinical retention undefined - L12 | Region allow-list (approved_regions), single-Region KMS keys, cross-Region copy off (dr_backup_region empty); organisation SCPs are written, whether they are applied is not verified | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `cloudflare-r2` | Cloudflare R2 | legacy | D2, D4 | yes | F7 | VC | Indefinite (no lifecycle policy) | Replaced by S3; app no longer connects. Deletion evidence still required | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `railway` | Railway | legacy | D2, D3, D4, D5, D6, D7, D8 | yes | F5, F6, F15, F16 | VC | VC - whether the old database and volumes were deleted is not evidenced | Infrastructure host; no code path calls it and production no longer runs there. Deletion of the old database, volumes and credentials still needs evidence (railway-to-aws-migration.md Part D) | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `vercel` | Vercel | active | D2, D4, D6 | yes | F1, F2, F3 | VC | VC (logs) | Direct API routing removes REST from the path; analytics limited to public pages | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `github` | GitHub | active | D1, D6 | no | F18 | VC | Artifacts per repository policy | No patient data in CI; Terraform plan artifacts are treated as D6 | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `nphies` | NPHIES (Saudi national health insurance exchange) | planned | D3, D4 | yes | - | VC (NEEDS NPHIES CONFIRMATION) | VC (NEEDS NPHIES CONFIRMATION) | Mutual TLS with the facility certificate; exact stored bytes only; per-environment gateway, simulator refused in production; enablement switches re-read at send time; no AI write tool | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `wafeq` | Wafeq (ZATCA e-invoicing platform) | planned | D2, D4, D5 | yes | - | VC (NEEDS WAFEQ CONFIRMATION) | VC (NEEDS WAFEQ CONFIRMATION; filed tax documents cannot be deleted) | Disabled by default; production key refused outside production; a clinic call requires its connected account; OTP never stored; no Wafeq templates or delivery channels | dpa, scc, transferRiskAssessment, subprocessorList, breachProcess |
| `tenant-configured` | Clinic-configured partner endpoints | tenant_configured | D2 | no | - | Chosen by the clinic | Chosen by the clinic | SSRF-guarded destinations; the clinic is the controller of that transfer | n/a (clinic is the controller) |
<!-- END GENERATED: subprocessors -->

## Rules

- A provider that is not in the register may not be called from production code (enforced by the egress spec).
- A field moves off `to_obtain` only by a reviewed change that names the document in `evidence`. The production gate (`compliance/production-gate.yaml`) refuses to mark `dpa-critical-processors`, `scc-or-alternative` or `transfer-inventory-complete` satisfied while the register still lists that evidence as missing (`compliance-docs.spec.ts`).
- `tenant_configured` rows are destinations a clinic chooses (webhooks, integrations). The clinic is the controller of that transfer; the destination is data, so it cannot be listed.
- Statuses of `legacy` / `planned` rows are decommissioning and hosting decisions, not endorsements. Railway, Cloudflare R2 and Resend need **deletion evidence** after migration (`Ziyarati-back/infra/runbooks/railway-to-aws-migration.md (Part D)`).

## What to collect per processor (plan section 18)

Purpose and data categories · storage and processing region · DPA · SDAIA SCC or counsel's written alternative · transfer risk assessment where counsel requires one · subprocessor list · retention and deletion terms · breach-notification process · support-access terms · certifications · residency options. Legal questions this feeds: L10, L11 (`Ziyarati-back/infra/docs/DATA-RESIDENCY.md (Part E)`).
