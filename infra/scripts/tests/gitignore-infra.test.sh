#!/usr/bin/env bash
# Guards the infra/ rules in .gitignore in BOTH directions (offline, no AWS):
#   1. infra SOURCE is never ignored again. a7226020 referenced p1-alarms.tf, detection.tf and gate scripts that a
#      blanket `/infra/*` rule had kept out of `git add .`, so they never reached CI and master went red.
#   2. LOCAL ARTEFACTS stay ignored: Terraform state holds secrets in plain text, plans can too, and backend.hcl
#      names account-specific buckets.
# `git check-ignore --no-index` evaluates the rules for a path whether or not it exists or is tracked.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"

fail=0
must_track=(
  infra/terraform/modules/monitoring/new-alarms.tf
  infra/terraform/modules/account-baseline/new.tf
  infra/terraform/modules/newmod/tests/newmod.tftest.hcl
  infra/terraform/modules/newmod/.terraform.lock.hcl
  infra/terraform/environments/production/new.tf
  infra/terraform/environments/production/terraform.tfvars
  infra/scripts/new-gate.sh
  infra/scripts/tests/new-gate.test.sh
  infra/scripts/new-check.cjs
  infra/runbooks/new.md
  infra/docs/NEW.md
  infra/.trivyignore.yaml
)
must_ignore=(
  infra/terraform/environments/production/.terraform/providers/x
  infra/terraform/modules/newmod/.terraform/modules/modules.json
  infra/terraform/bootstrap/terraform.tfstate
  infra/terraform/environments/staging-state/terraform.tfstate
  infra/terraform/environments/production/terraform.tfstate.backup
  infra/terraform/environments/production/.terraform.tfstate.lock.info
  infra/terraform/environments/production/tfplan
  infra/terraform/environments/production/prod.tfplan
  infra/terraform/environments/production/backend.hcl
  infra/terraform/environments/staging/backend.hcl
  infra/terraform/environments/production/crash.log
  infra/terraform/environments/production/secrets.auto.tfvars
  infra/terraform/environments/production/override.tf
  infra/terraform/modules/monitoring/.canary.zip
  infra/scripts/__pycache__/x.pyc
  infra/docs/db-access-review/terraform-show-v3.txt
)

for p in "${must_track[@]}"; do
  # Decide on -q alone: with -v, check-ignore also reports (and exits 0 on) a NEGATION match such as
  # infra/.gitignore's `!.terraform.lock.hcl`, which means "not ignored". -v is only for the message.
  if git check-ignore --no-index -q "$p"; then
    echo "FAIL: infra source would be ignored: $p  (rule: $(git check-ignore --no-index -v "$p"))"; fail=1
  fi
done
for p in "${must_ignore[@]}"; do
  if ! git check-ignore --no-index -q "$p"; then
    echo "FAIL: local artefact is NOT ignored and could be committed: $p"; fail=1
  fi
done

if (( fail )); then exit 1; fi
echo "gitignore-infra: ${#must_track[@]} source paths visible, ${#must_ignore[@]} artefact paths ignored"
