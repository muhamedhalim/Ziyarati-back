# Patient-identifier encryption rollout (audit F-20 / F-204)

**What it protects:** `customers.national_id` (national ID / iqama / passport number). It is stored as an `enc:v2:` envelope (AES-256-GCM) under a data key that AWS KMS wraps. Exact-match lookup and uniqueness use an HMAC blind index (`customers.national_id_bidx`) under a separate key.

**What changes for users:** nothing, except one deliberate limit. A **partial** ID search (typing the first digits) matches only rows not yet encrypted; once a row is encrypted, search finds it by the **whole** identifier. Partial matching would need the number in the clear in the database.

**Staff ID numbers (R2-3, approved 2026-11-11):** `staff_profiles.national_id` uses the same envelope and data key. Migration `1730172000000-StaffNationalIdEncryption` only widens the column to `text` (no value changes, safe on a populated table). There is **no blind index** for staff: nothing searches or de-duplicates staff by this value. Backfill and rollback take `--target staff` (below); the default target is `customers`.

**Out of scope here:** clinical free text stays protected by RDS disk encryption only. Say so if a regulator asks.

Nothing below is applied by the repo. Every step is yours, in this order. The code is safe to deploy first: with `FIELD_ENCRYPTION_MODE` unset it changes no stored value.

## 1. Deploy the code and the migration (mode off)

Migration `1730170200000-FieldEncryption` adds `data_encryption_keys`, widens `national_id` to `text`, adds `national_id_bidx` and its unique index. Additive; the old plaintext unique index stays until step 7.

Check: `node --run field-encryption -- status` (one-off task, API task definition; the image has no `npm`) prints `encrypted: 0`.

## 2. Create the KMS key (Terraform, `infra-production` environment)

In `terraform.tfvars` set `enable_field_encryption_key = true`. Plan; expect only: `aws_kms_key.field`, `aws_kms_alias.field`, and the `field-encryption` inline policy on the API and worker task roles. Apply through the gated workflow.

Check: `aws kms describe-key --key-id alias/zt-production-patient-identifiers --region eu-central-1` shows `KeyRotationEnabled` via `get-key-rotation-status`, `MultiRegion: false`.

## 3. Create the blind-index key (never the same as any other secret)

PowerShell, without printing it:

```powershell
# Windows PowerShell 5.1 has no RandomNumberGenerator.Fill: calling it fails and leaves $b all zeros.
$b = New-Object byte[] 32; $r = [Security.Cryptography.RandomNumberGenerator]::Create(); $r.GetBytes($b); $r.Dispose()
if (($b | Where-Object { $_ -ne 0 }).Count -lt 20) { throw "RNG failed" }
$cur = aws secretsmanager get-secret-value --region eu-central-1 --secret-id zt/production/app --query SecretString --output text | ConvertFrom-Json
$cur | Add-Member -NotePropertyName FIELD_BLIND_INDEX_KEY -NotePropertyValue ([Convert]::ToBase64String($b)) -Force
aws secretsmanager put-secret-value --region eu-central-1 --secret-id zt/production/app --secret-string ($cur | ConvertTo-Json -Compress)
Remove-Variable b,cur
```

Add `FIELD_BLIND_INDEX_KEY` to `api_app_secret_keys` and `worker_app_secret_keys` in tfvars (secrets are injected by name). **Back this key up** (a second sealed copy in the break-glass vault): losing it means every blind index must be rebuilt from decrypted values, which is possible (`reencrypt --all-blind`) but only while the data keys still work.

## 4. Turn it on

In `app_environment` (tfvars) set `FIELD_ENCRYPTION_MODE = "on"` and `FIELD_ENCRYPTION_KMS_KEY_ID = "alias/zt-production-patient-identifiers"`. Apply, force a new deployment of api and worker.

Boot refuses an unsafe combination (mode on without a KMS key or without the blind-index key; any local KEK in production). The first task creates the first data key; if two start together the unique index makes one yield.

Check: create a test patient with an ID; `SELECT left(national_id, 8), national_id_bidx IS NOT NULL FROM customers ORDER BY created_at DESC LIMIT 1` shows `enc:v2:` and `true`. CloudTrail shows `GenerateDataKey` and `Decrypt` on the key with `purpose = patient-identifiers`.

## 5. Encrypt the existing rows

One-off task with the API task definition:

```
node dist/src/field-encryption-run.js backfill          # dry run: counts only
node dist/src/field-encryption-run.js backfill --apply
node dist/src/field-encryption-run.js status            # plaintext: 0, missing_index: 0

# staff ID numbers (separate target; same key, no blind index)
node dist/src/field-encryption-run.js backfill --target staff          # dry run
node dist/src/field-encryption-run.js backfill --target staff --apply
node dist/src/field-encryption-run.js status --target staff            # plaintext: 0
```

Order matters: deploy the code and the staff migration first (step 1, mode still off), turn the mode on (step 4), then backfill both targets. Rolling the code back after staff IDs are encrypted needs `decrypt-all --target staff --apply` first, and the migration's `down()` refuses while any staff value is still encrypted.

Idempotent and resumable; run it again after an interruption. Exit code 1 means some rows hit the unique index (two IDs that differ only by case or spacing). They are counted, left as they were, and need a human decision. Counts only are printed, never an identifier.

## 6. Rotation

- **Data key** (routine, yearly or after any suspicion): `field-encryption-run.js rotate-key --apply`, then `reencrypt --apply`. Old keys stay readable until every row has moved; do not delete rows from `data_encryption_keys`.
  - Running API and worker tasks load data keys at boot, then reload them every 60 s and, at most once per 5 s, when a read meets an unknown key id (GAP-43). So a read of a re-encrypted row can fail for a few seconds on a task that has not reloaded yet, and then recovers without a restart. Expect a short burst of `Stored identifier cannot be decrypted` errors and a `field_encryption.key_refresh_failed` warning only if KMS or the database is unreachable.
  - To avoid even that burst, run `rotate-key --apply`, wait two minutes (or force a rolling restart of the API and worker services), and only then run `reencrypt --apply`.
- **KMS key material:** automatic (rotation is on); nothing to do.
- **Blind-index key:** set the old value as `FIELD_BLIND_INDEX_KEY_PREVIOUS`, the new one as `FIELD_BLIND_INDEX_KEY`, deploy, run `reencrypt --apply --all-blind`, then remove `..._PREVIOUS`.

## 7. Clean up (a later PR, after step 5 shows zero plaintext)

Drop the old plaintext unique index `UQ_customers_tenant_national_id` and remove the plaintext fallback branches in `CustomerService.assertNationalIdUnique`, `search` and `CustomerImportService.existingByNationalId`.

## Rollback

`field-encryption-run.js decrypt-all --apply` writes plaintext back and clears the index (needs the data keys and KMS access). Then set `FIELD_ENCRYPTION_MODE=off`. Do **not** schedule deletion of the KMS key or delete rows from `data_encryption_keys` while any `enc:v2:` value exists: that is permanent loss of those identifiers (the key deletion window is 30 days).

## Limits and honest risks

- Database access alone (a stolen snapshot, a SQL-injection read) no longer yields identifiers. Code execution **inside** the API task can still decrypt, because the task holds the unwrapped data keys in memory.
- The blind index lets someone with database access confirm a **guessed** identifier only if they also hold the blind-index key. Keep it out of the database and out of backups of it.
- Reports or exports that read `national_id` through the entity layer are decrypted automatically; any new raw SQL that selects the column returns the envelope and must decrypt it (see `SubjectExportService`).
