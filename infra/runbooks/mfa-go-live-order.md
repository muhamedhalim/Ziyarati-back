# MFA go-live order (prepared 2026-11-02, nothing applied)

Each step needs a named human. Stop and roll back at the first failure.

1. **Commit + CI**: backend (status endpoint, audit rows) and frontend (MfaSettingsCard) on a branch; CI green.
2. **Deploy backend, then frontend** via `deploy-aws.yml` (reviewer approval). Check `GET /api/v1/auth/mfa/status` is 401 without a session.
3. **Inventory** (read-only): run `infra/runbooks/sql/mfa-readiness.sql` through `zt-production-psql`. Need `active_super_admins >= 2`.
4. **Enrol** every super admin and platform staff member in Settings (platform: System Settings; clinic owners: Settings -> Security). Save recovery codes offline. Support/sales have no settings page: enrol them via the forced flow or add a page first.
5. **Re-run inventory**: `enrolled` = `active_super_admins`; each admin signs out/in and sees the code prompt.
6. **Terraform**: reconcile drift (Route A in `mfa-terraform-change.md`; decide `ENABLE_INTEGRATION_DOCS`), apply the drift plan, deploy.
7. **Date**: uncomment `MFA_ENFORCE_FROM` (3+ days ahead), apply the MFA-only plan, deploy. Notify clinic owners/managers.
8. **After the date**: unenrolled Tier-1 test account gets `mfaEnrollmentRequired` with no `Set-Cookie`; patient login unchanged; alarms flat 24 h.
9. **Step-up**: uncomment `MFA_STEP_UP_ENABLED`, apply, deploy; confirm a refund prompts for a code.
10. A week later: `MFA_ENFORCE_CLINICAL_FROM`.

Rollback: comment the line(s), re-plan/apply, deploy. Lost device: see `mfa-rollout.md`.
