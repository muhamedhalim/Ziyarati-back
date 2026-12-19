# Storage purge (P2-05): worker-only S3 version deletion

**Status (2026-11-23, SIA-19):** code complete, unit-tested, and the purge path is deployed (production runs the worker processor). `restrict_api_version_purge = true` is now **set in production tfvars** and wired through `environments/production/main.tf`, but **not applied**. The apply is the owner's, inside a window, with steps 3, 6 and 7 below run around it. `storage-purge.boundary.spec.ts` proves no API code path calls `purgeObject` / `purgeTenantPrefix`. Rollback: `false` + apply.
Do not switch it on until every box below is ticked with evidence.

> **Status refresh 2026-12-19.** `restrict_api_version_purge = true` is in the production tfvars, and [APPLY-LOG.md](APPLY-LOG.md) records "API version-purge restriction" in the production apply of **2026-11-24** (07:26–07:34). The "not applied" status line above is therefore superseded. Whether the checklist steps around the apply were run, and with what evidence, is not recorded here. The live API task-role policy was not re-read on 2026-12-19.

## What changed

| Flow | Before | Now |
|---|---|---|
| Customer-file delete (`CustomerFileService.remove`) | Row removed, then the **API** purged S3 synchronously; a failure was logged and the request still answered 200 | Row removal + a purge **request** (`outbox_jobs`) in **one transaction**; the worker purges. If the request cannot be recorded, nothing is removed and the call fails (retryable). |
| Failed-upload cleanup (`StorageService.discardOrphan`, used by customer files, `/uploads`, AI training files) | API purged S3 | API writes a purge request; the worker purges. If the request cannot be recorded (database also down) it logs `ORPHANED_OBJECT <key>`. |
| Patient erasure (`SubjectErasureService`) | API purged each object after the commit; a failure gave a PARTIAL result and "retry" had no real path | Purge request written **inside the erasure transaction**. The API returns **PARTIAL** (never COMPLETED) with a `queued` storage entry; the data-subject request is **IN_PROGRESS** (set in the same transaction). The worker purges every key, appends a **COMPLETED** evidence record and only then completes the request. |
| Tenant offboarding (`tenant-offboard` CLI) | Operator purges the prefix | Unchanged: runs with the **operator's** credentials, not the API role. |

Completion condition for an erasure: the worker has removed every version of every stored object **and** appended a `COMPLETED` row to `deletion_evidence` (referencing the original via `report.options.completesEvidenceId`) **and** moved `data_subject_requests.status` to `COMPLETED`. Until then the API and the request say PARTIAL / IN_PROGRESS.

Behaviour changes callers can see:
* `DELETE /customers/:id/files/:fileId` returns `{ id, deleted: true, storage: "purge_queued" | "none" }`. The file is unreachable through the app immediately; the bytes disappear when the worker confirms (seconds when healthy).
* A data-subject deletion with stored files returns `result.status = "PARTIAL"` and `request.status = "IN_PROGRESS"` until the worker finishes. A UI that expected `COMPLETED` immediately must show "in progress".

## Safety properties (and the tests that pin them)

| Property | Where |
|---|---|
| Tenant isolation: every key must sit under the job's own `<tenantId>/`, no `..`, no leading `/`, not the bare prefix; a foreign key is a **permanent** rejection with **no S3 call** | `assertPurgeKey` (`storage-purge.service.ts`), re-checked in `StoragePurgeProcessor`; `storage-purge.service.spec.ts`, `storage-purge.processor.spec.ts` |
| Authorization | Job names registered (fail-closed registry) as SYSTEM tier so a suspended/offboarded tenant is still purged; jobs originate only from an outbox row written inside an authorised deletion |
| Idempotency | outbox `dedupe_key` = BullMQ job id (`objectPurgeDedupeKey`, `erasurePurgeDedupeKey`); purging an already-purged key is a no-op; the COMPLETED evidence row is written at most once |
| Retries | 10 attempts, exponential 10 s base (about 2.8 h); failed jobs kept 7 days |
| Failure handling | Single object: `ORPHANED_OBJECT <key>` error log. Erasure: appended `FAILED` evidence row + `ERASURE_STORAGE_PURGE_FAILED` log; the request stays IN_PROGRESS; the failed job still holds the keys |
| Audit | Append-only evidence (counts and names only), `STORAGE_PURGE_OK` / `ERASURE_STORAGE_PURGED` info logs (no keys, no patient data) |
| No bypass | `storage-purge.boundary.spec.ts` fails the build if anything but the processor / offboarding service calls `purgeObject` / `purgeTenantPrefix` |
| Atomicity | purge request commits or rolls back with the row deletion (`subject-erasure.service.spec.ts`, `customer-file.service.spec.ts`; real-database version in `test/integration/subject-erasure.int-spec.ts`) |

## Terraform

`modules/ecs/iam.tf`:
* New `aws_iam_role_policy.worker_version_purge` (always attached to the **worker** role): `s3:DeleteObjectVersion`, `s3:ListBucketVersions`.
* New variable `restrict_api_version_purge` (default **false**). When `true`, the shared policy attached to the **API** role drops those two actions. Plain `s3:DeleteObject` (delete marker, recoverable) stays.
* `terraform test` covers both settings.

Applying with the default adds only the extra worker inline policy (additive). It changes nothing for the API.

## Rollout checklist (needs a real environment; none of this was run during implementation)

1. [ ] Deploy the new image (API + worker). Confirm the worker log shows the `StoragePurgeProcessor` queue `storage-purge` and no startup errors.
2. [ ] Integration tests against PostgreSQL pass: `npm run test:int` including `test/integration/subject-erasure.int-spec.ts` (updated for the queued flow; **not run here**, no database available).
3. [ ] Staging or a test tenant, **IAM still unrestricted**:
   * [ ] Delete a customer file. `outbox_jobs` gets a `storage.purgeObject` row, it becomes PUBLISHED, the worker logs `STORAGE_PURGE_OK`, and `aws s3api list-object-versions --prefix <key>` returns nothing (versions **and** delete markers).
   * [ ] Upload with a forced DB failure (or kill the DB write): the orphan is purged by the worker.
   * [ ] Run a DELETION data-subject request with `clinical: erase` on a patient with files. Immediately: result PARTIAL, request IN_PROGRESS. Within about a minute: request COMPLETED and `deletion_evidence` shows PARTIAL then COMPLETED rows. S3 has no versions left.
   * [ ] Break the worker's S3 access on purpose (or point the job at a key you cannot delete): confirm retries, then (after the budget, or by temporarily lowering attempts) a FAILED evidence row, the `ERASURE_STORAGE_PURGE_FAILED` log, and the request still IN_PROGRESS.
4. [ ] Apply Terraform with the default (adds `storage-version-purge` to the worker role). Re-run the step-3 flows: all still pass.
5. [ ] Set `restrict_api_version_purge = true`, plan (expect exactly: API role inline policy updated), apply.
6. [ ] IAM simulator: the API role is **denied** `s3:DeleteObjectVersion` and `s3:ListBucketVersions`, the worker role is **allowed**:
   ```bash
   aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::<acct>:role/zt-production-api-task \
     --action-names s3:DeleteObjectVersion s3:ListBucketVersions \
     --resource-arns arn:aws:s3:::zt-production-uploads-<acct>/x arn:aws:s3:::zt-production-uploads-<acct>
   ```
7. [ ] Repeat step 3 with the restriction **on**. API-initiated delete leaves only a delete marker if anything bypassed the queue; none should.
8. [ ] Record evidence (dates, outputs, no values) in `DISASTER-RECOVERY.md` and close P2-05.

## Rollback

* IAM: set `restrict_api_version_purge = false` and apply (restores the API grant).
* Code: the previous behaviour was synchronous purge in the API; reverting the application commit restores it. Any `storage-purge` outbox rows already written are harmless (they are only consumed by the worker).

## Operating notes

* Stuck erasure: look for `ERASURE_STORAGE_PURGE_FAILED` / a `FAILED` evidence row. Fix the cause (usually IAM or S3), then retry the failed `storage-purge` job from the failed set (it still holds the keys) - the worker's purge is idempotent.
* Stuck single object: `ORPHANED_OBJECT <key>`; purge it by hand once the cause is fixed, or retry the failed job.
* An outbox row stuck FAILED is the existing `OUTBOX_ROW_FAILED` alarm.
* The uploads bucket has no Object Lock and is not in AWS Backup yet (P2-04). Until then a purge is irreversible - that is the point of an erasure, but it is also why the API role should not hold the right.

## Known limits

* Erasure keys are carried in the job payload (opaque `<tenant>/<docType>/<uuid>.<ext>` strings). A failed job keeps them in Redis for up to 7 days.
* More than 2,000 stored files for one patient is rejected (the erasure rolls back); erase in batches.
* The legacy `file_url`-only rows (external URLs) are not purged, as before.
