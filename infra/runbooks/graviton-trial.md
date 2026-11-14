# Graviton (ARM64) trial (P3-2 / PERF-02)

Expected gain: about 20 % lower compute price for the same size (Fargate ARM64, RDS `db.t4g`). The risks are native
modules (bcrypt, sharp or similar must have an arm64-musl build) and a multi-architecture image. **Production stays on
x86_64 until this passes on staging.** `modules/ecs` already takes `cpu_architecture = "ARM64"`.

## 1. Check the native modules first (no AWS needed)

```bash
docker buildx build --platform linux/arm64 -t zt-backend:arm64-test --load .
docker run --rm --platform linux/arm64 --entrypoint node zt-backend:arm64-test -e "require('bcrypt'); console.log('bcrypt ok', process.arch)"
```

Repeat the `require` for every native dependency listed by `npm ls --all | grep -i "gyp\|prebuild\|napi"`.
If one fails to load, stop here: record which and why.

## 2. Staging

1. Build and push a multi-arch image tagged with the commit SHA (`docker buildx build --platform linux/amd64,linux/arm64 --push ...`);
   the ECR tag stays immutable and the deploy script pins the manifest-list digest.
2. In `environments/staging`, set `cpu_architecture = "ARM64"` on the ECS module and apply through the gated workflow.
3. Run the full backend e2e against staging and the load run from `capacity-proof.md`; compare p95/p99 and CPU with the
   x86 numbers from the same run.
4. Database: change staging RDS to `db.t4g.small` (a brief outage on a stopped-most-of-the-time instance) and repeat step 3.

## 3. Production

Only after step 2 is green for a week: change `cpu_architecture` and the RDS class in a quiet window, one at a time
(the RDS class change needs the Multi-AZ failover window). Rollback is setting `X86_64` / the old class again.

## 4. Record

File the comparison (price, p95, CPU, any failing module) as `docs/infrastructure/graviton-trial-YYYY-MM-DD.md`.
