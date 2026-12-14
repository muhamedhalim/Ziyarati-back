## What and why

<!-- One or two sentences. Link the spec / issue. -->

## Checks

- [ ] Tests added or updated, and run
- [ ] No secrets, `.env` files or patient data in the diff

### Database migrations (skip if none). See `infra/docs/MIGRATIONS-BOUNDED.md`

- [ ] **Expand** only: the image running in production now still works on the new schema (rollback stays safe)
- [ ] **Contract** (drop / rename / type change / bulk `DELETE` or `UPDATE`): the code that used the old structure shipped at least one release and 24 h ago, and the owner signed off
- [ ] Indexes on existing tables use `CONCURRENTLY` (with `transaction = false`); new constraints on existing tables use `NOT VALID`, validated in a later migration
- [ ] Large backfills run as batched jobs, not inside the migration

### Infrastructure (skip if no `infra/` change)

- [ ] `terraform fmt` / `validate` / `test` pass
- [ ] The plan shows no `-/+` replacement or destroy of a data resource; if it does, the reason and the exact `allow_destroy` addresses are written here
