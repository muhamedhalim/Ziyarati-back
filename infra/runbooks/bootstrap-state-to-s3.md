# Move the bootstrap Terraform state into S3 (GAP-14 / task 3.3)

**Why.** `infra/terraform/bootstrap` creates the remote-state bucket, the KMS key, the GitHub OIDC provider and the
CI plan/apply roles. Its own state file is the only copy of that mapping and today it exists only at
`infra/terraform/bootstrap/terraform.tfstate` on one workstation (git-ignored). Losing or corrupting that file means
the bucket, key and roles can no longer be managed by Terraform without importing every resource by hand. The
platform stack already keeps its state in the same bucket.

**Who.** An operator with the admin credentials used for the bootstrap. Not run by CI: nothing here is automated, and
the CI plan role is read-only.

**Cost / risk.** No AWS resource changes; the state file is uploaded to the existing bucket (versioned, KMS-encrypted,
TLS-only). About 10 minutes. The one real risk is a wrong `key`, which would start an empty state: step 4 guards it.

## Preconditions

- The bootstrap has been applied at least once, so `terraform output state_bucket` works from this folder.
- You are in the account the state describes: `aws sts get-caller-identity` shows the production account.
- No one else is running Terraform against the bootstrap.

## Steps

1. **Back up the local state** outside the repo (encrypted drive or password manager attachment):

   ```bash
   cd infra/terraform/bootstrap
   terraform state pull > ~/bootstrap-state-backup.json           # outside the repo; never commit a state file
   terraform state list | wc -l                                   # note the resource count
   ```

2. **Enable the backend block.** Copy the example (it is deliberately not a `.tf` file until you do this):

   ```bash
   cp backend.s3.tf.example backend.tf
   ```

3. **Write `backend.hcl`** (git-ignored; none of it is secret):

   ```hcl
   bucket     = "<terraform output -raw state_bucket>"
   key        = "bootstrap/terraform.tfstate"
   region     = "eu-central-1"
   kms_key_id = "<terraform output -raw state_kms_key_arn>"
   ```

4. **Migrate.** Terraform asks whether to copy the existing state to the new backend; answer `yes`:

   ```bash
   terraform init -migrate-state -backend-config=backend.hcl
   ```

5. **Prove it** before deleting anything:

   ```bash
   terraform state list | wc -l          # same count as step 1
   terraform plan -var-file=production.tfvars   # "No changes."
   aws s3 ls s3://<bucket>/bootstrap/    # terraform.tfstate present
   ```

   A plan that wants to create the bucket or the roles means the state did not migrate. Stop, restore the backup with
   `terraform state push`, and do not delete the local file.

6. **Remove the local copy** only after step 5 is clean: delete `terraform.tfstate` and `terraform.tfstate.backup` from
   the workstation and keep the step 1 backup in the offline location. `backend.tf` stays uncommitted: a brand-new
   account must still bootstrap with local state once. Anyone running the bootstrap later repeats steps 2-4 on their
   machine (or keeps their own `backend.tf`).

## What this does not cover

- **Live provider keys on the workstation.** The local `.env` holds live-looking OpenAI and Meta credentials. Rotate
  them (`secret-rotation.md`) and keep only a scrubbed `.env.example`; this runbook does not touch them.
- **Who can read the state.** The CI plan role can read every key in the bucket (read-only) and the CI apply role is
  AdministratorAccess in the production environment, so the bootstrap key is readable and writable by them as well.
  The state holds resource identifiers, not secrets. If that is not acceptable, give the bootstrap its own bucket.
- **Disaster recovery of the bucket itself.** It is versioned (90 days of noncurrent versions) but single-Region; a
  cross-Region copy waits for decision D-1.

## Done when

`terraform plan` in `infra/terraform/bootstrap` works from a machine that has never held the old file, and the workstation
has no `terraform.tfstate`.
