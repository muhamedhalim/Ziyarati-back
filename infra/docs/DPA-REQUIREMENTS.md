# Processor agreements: what is missing and who must decide

Audit item R1-8 (2026-11-11). Companion to `SUBPROCESSORS.md` (the generated register) and `compliance/production-gate.yaml` items `dpa-critical-processors`, `scc-or-alternative`, `transfer-inventory-complete`.

**Status in one line: no DPA, SCC, transfer risk assessment, subprocessor list or breach-notification document for any provider is held in this repository, and this file does not say one exists.** Nothing here is legal advice or a compliance claim. Legal conclusions are for counsel. Privileged and signed documents are not committed: they live in the contract repository and are referenced from the gate file as `external: <where>`.

## 1. Per-processor position

Facts come from `src/modules/data-governance/subprocessor-register.ts` as of 2026-11-11; the last column says what the platform can and cannot do about it.

| Processor | Why it matters | Data (health?) | Critical for the gate? | Missing contractual evidence | Operational control already in code |
|---|---|---|---|---|---|
| OpenAI | AI assistant | D2, D4 (yes) | yes | DPA, SCC or counsel alternative, transfer risk assessment, subprocessor list, breach process; zero-retention terms **not evidenced** | Minimiser tokenises names/phones/emails, removes IDs, cards, DOB; vision off by default |
| Meta (WhatsApp) | patient messaging | D2 | yes | same five; Saudi storage option **not** listed (`OV`) | content policy at both send seams; marketing needs recorded opt-in |
| Tap Payments | payments (patient payments **disabled**) | D2, D5 | yes | same five | hosted page only; no card data enters the system |
| Vercel | frontend and REST path today | D2, D4, D6 (yes) | yes | same five; log retention `VC` | direct API routing would remove REST from the path (not enabled) |
| Amazon Web Services | hosting | D2-D8 (yes) | yes | same five; region decision is itself a legal question (L1/L2) | region allow-list, single-Region keys, replication denied; SCPs written, **not applied** |
| GitHub | CI | D1, D6 | no | same five | no patient data in CI; plan artifacts treated as D6 |
| Geoapify | address search | D1 | no | same five | server-side proxy, no patient identifier sent |
| Amazon SES | email | D2 | yes (the gate names "the email provider") | **not in the register as its own row**; covered only under AWS | — |
| Railway, Cloudflare R2, Resend | legacy / decommissioning | D2-D8 | no | **deletion evidence**, not a DPA | app no longer connects (Railway: still listed `active`, confirm) |
| Clinic-configured endpoints | clinic webhooks | D2 | n/a | n/a: the clinic is the controller | SSRF guard |

Two register questions for the owner: (a) SES is the email provider in production but has no row of its own, so `transfer-inventory-complete` cannot honestly be satisfied until it is added or explained under AWS; (b) Railway is listed `active` while the notes say no code path calls it.

## 2. What to collect from every critical processor

Mark each cell with a document reference and a date, or leave blank. Do not mark it from a vendor's web page.

| Requirement | OpenAI | Meta | Tap | Vercel | AWS | SES (AWS) |
|---|---|---|---|---|---|---|
| Signed DPA with Ziyarati as processor/controller role stated | | | | | | |
| Instructions, purpose limitation, confidentiality of personnel | | | | | | |
| Subprocessor list and change-notice / objection right | | | | | | |
| Storage and processing regions; whether Saudi data leaves the Kingdom | | | | | | |
| SDAIA SCCs or counsel's written alternative (`legal`) | | | | | | |
| Transfer risk assessment where counsel requires one (`legal`) | | | | | | |
| Breach notification: to Ziyarati within what time, by what channel, with what content | | | | | | |
| Retention and deletion terms; deletion evidence at termination; training-on-data terms (AI vendors) | | | | | | |
| Support-access terms (who at the vendor can see data, under what control) | | | | | | |
| Audit / certification evidence they will provide | | | | | | |
| Assistance with data-subject requests | | | | | | |
| Term, termination, data return | | | | | | |

## 3. Operational requirements that sit beside the contracts

These are things the platform or the owner must have, whatever the DPAs say:

1. **Clinic-side agreements.** Ziyarati's own terms with each clinic (controller to processor, or joint roles per flow, L9): scope, instructions, sub-processor list, breach-notification duty and timing, deletion on exit. Not in the repository; counsel to supply.
2. **Processor breach intake.** Who receives a vendor's breach notice, where it is logged, and how it reaches the incident commander (`INCIDENT-RESPONSE.md` sections 1 and 8). Needs a monitored mailbox, which section 4 of that file shows is not yet proven.
3. **Right to delete / export.** Exists in code for tenants and data subjects (`tenant-offboarding`, `SubjectExportService`); the vendors' side (OpenAI, Meta, Tap) is contractual.
4. **Retention schedule approved by counsel.** Proposed durations are in `terraform.tfvars` (dry run) and `RETENTION-POLICY.md`; legal sign-off outstanding (L12).
5. **Residency decision.** `eu-central-1` is an owner risk acceptance (decision D-1), **not** a legal approval (`legal-hosting-approval` is open).
6. **Records of processing.** The register and `DATA-RESIDENCY.md` flows F1-F18 are the technical input; the legal record is counsel's.
7. **Review cycle.** Each DPA reviewed at least yearly and on any processor change (*proposed*).

## 4. Items that need a person, not code

| Item | Needs | Gate item |
|---|---|---|
| Legal approval of the hosting location | counsel | `legal-hosting-approval` |
| DPAs signed with each processor | owner + vendor | `dpa-critical-processors` |
| SCCs or alternative, risk assessments | counsel | `scc-or-alternative` |
| Transfer inventory review F1-F18 incl. SES and Railway rows | owner | `transfer-inventory-complete` |
| Named owner per deferred gate item (all `UNASSIGNED`) | owner | all seven; deferrals expire **2026-12-10** |
| Names, deadlines and a tested alert route in the incident runbook, one tabletop | owner + counsel | `incident-response-runbook` |

## 5. How a gate item is closed

Per `compliance/README.md`: a reviewed change sets `status: satisfied` with `evidence` (an existing path, or `external: <where>`), `approved_by` and `date`. `src/modules/data-governance/compliance-docs.spec.ts` refuses the three processor items while the register still lists the evidence as missing, so the register (`subprocessor-register.ts`) changes in the same pull request. Do not change a status without the document in hand.
