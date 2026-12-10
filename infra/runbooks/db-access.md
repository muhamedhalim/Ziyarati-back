# Human database access (DBeaver) over SSM

RDS stays private. Path: laptop -> SSM port forward -> `zt-production-dbaccess` (no inbound, no public IP) -> RDS :5432.
Terraform: `modules/db-access`, switched by `enable_db_access`. Credential secret: `zt/production/db-readonly`.

**Out of scope (separate future task):** a dedicated, audited admin-access path for `ziyarati_admin`. Nothing in this change gives the
bastion, the new secret, DBeaver or Terraform that account. The admin credential is used twice by hand, by the operator: the existing
ops `psql` task (phase B) and the one-time role creation (phase C).

## Who can do what, and what is NOT enforced
Named operator (the only principal that will read the secret and start tunnels): `arn:aws:iam::<account-id>:user/ziyarati-terraform`
(the credentials on the operator's laptop; `aws sts get-caller-identity` must show exactly this ARN).

| Control | What it does | Strength |
|---|---|---|
| Secret resource policy | Explicit Deny of Get/Put/Update/RestoreSecret to every principal except `db_access_operator_arns` | Enforced against non-admins and the CI role; **removable by any administrator** (PutResourcePolicy/DeleteResourcePolicy are deliberately not denied, so Terraform can manage and roll back) |
| `zt-production-dbaccess-sessions` managed policy | Allows `ssm:StartSession` on this instance and the `AWS-StartPortForwardingSessionToRemoteHost` document only (no shell, no other document) | Applies only to principals it is attached to; created UNATTACHED |

**Accepted residual risk (not an enforced restriction):** `AdministratorAccess` is held by the operator user and by role
`zt-production-tf-apply` (GitHub environment `infra-production`). An administrator can attach the sessions policy to itself, start any
session, or edit/remove the secret policy. Nothing in this change prevents that. Only an Organizations SCP would, and the account is not in an
organisation. Compensating control, not yet built: alarm on CloudTrail `StartSession`, `PutResourcePolicy`, `DeleteResourcePolicy`.
The tunnel's destination host is a client-supplied parameter; the bastion's security group (egress 5432 to the RDS group, 443 anywhere) is the
actual limit on where a tunnel can go.

## Execution sequence
Phases A to E are separate. Run them in order, one at a time; B may be run before A (it needs no new infrastructure) and a failed B means
do not run A. Nothing here is approved until the owner says so.

### A. Infrastructure deployment (saved plan only)
Plan file: `infra/terraform/environments/production/dbaccess-targeted-v3.tfplan` (11 to add, 0 to change, 0 to destroy).
SHA-256: `a8c6738a4ec022a3dad9c54e414040261638434a73033eb22cf0dea9c417f285`. v1 and v2 are superseded and must never be applied.
Never run `terraform plan` here: the plan is a reviewed artefact. If apply says the plan is stale, STOP and get a new review and checksum.
```powershell
Set-Location D:\projects\Ziyarati-full\Ziyarati-back\infra\terraform\environments\production
$env:TF_VAR_account_id = "<account-id>"   # the EXPECTED_ACCOUNT pin in infra/scripts/zt-power.sh
$expected = "a8c6738a4ec022a3dad9c54e414040261638434a73033eb22cf0dea9c417f285"
if ((Get-FileHash .\dbaccess-targeted-v3.tfplan -Algorithm SHA256).Hash.ToLower() -ne $expected) { throw "plan file changed: stop" }
terraform show -no-color .\dbaccess-targeted-v3.tfplan | Select-String "^Plan:"      # must read: Plan: 11 to add, 0 to change, 0 to destroy.
terraform apply .\dbaccess-targeted-v3.tfplan                                         # applies only that file
```
Post-apply checks (no database access):
```powershell
terraform output -json db_access
aws ssm describe-instance-information --region eu-central-1 --query "InstanceInformationList[].[InstanceId,PingStatus]" --output text   # Online after 1-2 min
aws ecs describe-services --region eu-central-1 --cluster zt-production --services zt-production-api zt-production-worker --query "services[].[serviceName,runningCount,desiredCount]" --output text   # still 2/2 and 1/1
```

### B. Live database preflight (catalog only, through the existing ops task)
Reads `pg_catalog` metadata only (schemas, relation counts, view definitions, SECURITY DEFINER functions, extensions, role names). No
application rows. The task runs as the admin from the RDS master secret (injected by ECS, not in the override) with
`default_transaction_read_only=on` forced.
```powershell
powershell -File D:\projects\Ziyarati-full\Ziyarati-back\infra\scripts\db-preflight-task.ps1
```
Command it runs (for review): `aws ecs run-task --cluster zt-production --launch-type FARGATE --task-definition zt-production-psql
--network-configuration <worker SG, app subnets, no public IP> --overrides <command: sh -c "echo <base64 SQL> | base64 -d > /tmp/preflight.sql && psql -v ON_ERROR_STOP=1 -f /tmp/preflight.sql", env PGOPTIONS>`.
The output lands in log group `/ziyaratech/production/ops`, stream `ops/psql/<task id>`.
Go/no-go: proceed only if `public` is the only application schema, there are no views you do not recognise, and the SECURITY DEFINER
section is empty or reviewed. (`db-readonly-role.sql` also refuses to run if a non-extension SECURITY DEFINER function exists in `public`.)

### C. Read-only role creation (admin, over the tunnel)
Ownership model (phase B): schema `public` and the application tables are owned by `ziyarati_app`, so GRANTs must run as that owner.
`db-readonly-role.sql` creates the role as `ziyarati_admin`, then `SET ROLE ziyarati_app` for the grants (no `ziyarati_app` password is
needed or fetched), then verifies every grant from the catalog. It aborts, in one transaction with nothing changed, unless: database is
`ziyarati`; `public` is owned by `ziyarati_app`; `ziyarati_admin` has CREATEROLE and can `SET ROLE ziyarati_app`; no relation in `public`
has another owner; no SECURITY DEFINER function exists. It never changes ownership of anything.

**C0 (read-only, needs its own approval):** `powershell -File infra\scripts\db-preflight-task.ps1 -SqlName db-ownership-inspect.sql`
answers whether `ziyarati_admin` can SET ROLE `ziyarati_app` on this server (PostgreSQL 17.9). **Run 2026-11-03 (task
295b65139c07466892b709790525cde0, exit 0): `can_set_role = t`** (membership granted by `rdsadmin`, inherit and set options true, no ADMIN
option). `public`, the database and all 174 tables and 6 sequences are owned by `ziyarati_app`; the only other owner is `rdsadmin`
(the two `pg_stat_statements` extension views, which the SQL excludes). No default privileges, no event triggers, no `ziyarati_readonly` yet.
So C1 is NOT needed.

**C1 (only if C0 says `can_set_role = f`; a production permission change, needs its own approval):** as `ziyarati_admin`, and only if C0
shows it holds ADMIN OPTION on `ziyarati_app`: `GRANT ziyarati_app TO ziyarati_admin WITH SET TRUE, INHERIT FALSE, ADMIN FALSE;`
It lets the admin switch to the owner without inheriting its privileges. After C2: `REVOKE ziyarati_app FROM ziyarati_admin;`.
If the admin has no ADMIN OPTION either, STOP: the only remaining ways are the `ziyarati_app` credential (not retrieved here) or an
owner-run session, and either needs a new decision.

Terminal 1, tunnel (leave open). Terminal 2, everything else.
```powershell
# Terminal 1
$id = (terraform -chdir=D:\projects\Ziyarati-full\Ziyarati-back\infra\terraform\environments\production output -json db_access | ConvertFrom-Json).instance_id
aws ssm start-session --region eu-central-1 --target $id --document-name AWS-StartPortForwardingSessionToRemoteHost `
  --parameters '{"host":["zt-production-pg.cj6ci86wm85b.eu-central-1.rds.amazonaws.com"],"portNumber":["5432"],"localPortNumber":["15432"]}'
```
Docker-to-host tunnel: the SSM plugin listens on the laptop's `127.0.0.1:15432`. A container reaches that listener as
`host.docker.internal:15432` (Docker Desktop). Tested locally against a listener bound to `127.0.0.1` only (a Python relay standing in
for the plugin): the container connected. Not yet tested against the real SSM plugin and RDS; if it fails, nothing has been changed.
```powershell
# Terminal 2
$ro  = Join-Path $env:TEMP "zt-ro"
$sql = "D:\projects\Ziyarati-full\Ziyarati-back\infra\runbooks\sql"
aws sts get-caller-identity --query Arn --output text          # must be user/ziyarati-terraform
python D:\projects\Ziyarati-full\Ziyarati-back\infra\scripts\db-readonly-setup.py --host zt-production-pg.cj6ci86wm85b.eu-central-1.rds.amazonaws.com --out $ro
$m = aws secretsmanager get-secret-value --region eu-central-1 --secret-id "rds!db-51b486e2-ca1b-4cda-baef-64d81359e892" --query SecretString --output text | ConvertFrom-Json
$env:PGPASSWORD = $m.password; $env:PGSSLMODE = "require"; Remove-Variable m
docker run --rm -e PGPASSWORD -e PGSSLMODE -v "${sql}:/sql:ro" -v "${ro}:/ro:ro" postgres:17-alpine `
  psql -h host.docker.internal -p 15432 -U ziyarati_admin -d ziyarati -v ON_ERROR_STOP=1 -f /ro/readonly.vars.sql -f /sql/db-readonly-role.sql
Remove-Item $ro -Recurse -Force; Remove-Item Env:PGPASSWORD, Env:PGSSLMODE
```
Exposure: the password exists only in Python memory, a temp JSON (deleted immediately) and Secrets Manager (CloudTrail redacts it).
The database and its logs see only a SCRAM verifier (cannot authenticate by itself), passed in a file, never as an argument.
Terraform state, plan and outputs hold neither. Rerun this phase (script, then SQL) to rotate, or after a migration adds tables
(new tables are not auto-granted on purpose). If the SQL fails after the script ran, the secret holds a password the database does not
know: run both again.

### D. DBeaver connection verification
Tunnel up (phase C, terminal 1). In DBeaver: host `127.0.0.1`, port `15432`, database `ziyarati`, user `ziyarati_readonly`, SSL mode
`require`. Get the password locally: `aws secretsmanager get-secret-value --secret-id zt/production/db-readonly --query SecretString --output text`
and copy the `password` field; never paste it into chat or tickets. Run:
```sql
select current_user, version();
select ssl, version as tls_version from pg_stat_ssl where pid = pg_backend_pid();   -- ssl = true
create table public.zz_probe(i int);                                                -- must fail
insert into <any table> select ...;                                                 -- must fail
select * from <table with a credential column>;                                     -- must fail (permission denied); select the other columns instead
```
Also confirm the application is unaffected: API 2/2, worker 1/1, `https://<api-domain>/health` returns 200.
When finished: Ctrl+C the tunnel, close DBeaver, `aws ec2 stop-instances --region eu-central-1 --instance-ids $id`.

### E. Rollback (tested on a local Postgres 17 with an active session and an owned table)
Plain `DROP ROLE` fails while the role has grants or owns objects, and an open session keeps running until terminated. As admin, in order:
```sql
ALTER ROLE ziyarati_readonly NOLOGIN;
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'ziyarati_readonly';
REASSIGN OWNED BY ziyarati_readonly TO ziyarati_admin;   -- ownership only, before DROP OWNED, or DROP OWNED deletes what it owns
DROP OWNED BY ziyarati_readonly;                         -- revokes its grants in this database
DROP ROLE ziyarati_readonly;
```
Pre-check: `SELECT count(*) FROM pg_shdepend WHERE refobjid = 'ziyarati_readonly'::regrole AND deptype = 'o';` (0 means it owns nothing).
Then remove the infrastructure through the same reviewed flow with a NEW saved destroy plan (never reuse the apply plan):
```powershell
terraform plan -destroy -target="module.platform.module.db_access" -out dbaccess-destroy.tfplan
(Get-FileHash .\dbaccess-destroy.tfplan -Algorithm SHA256).Hash        # record, review `terraform show`, get approval
terraform apply .\dbaccess-destroy.tfplan
```
The secret policy does not block this: it denies only Get/Put/Update/RestoreSecret value actions; Describe, PutResourcePolicy,
DeleteResourcePolicy and DeleteSecret are untouched, and the provider's read of the secret uses none of the denied actions. Quick
off-switch without destroying: remove only `aws_vpc_security_group_ingress_rule.rds_from_bastion`. The secret keeps a 30-day recovery
window; free the name now with `aws secretsmanager delete-secret --secret-id zt/production/db-readonly --force-delete-without-recovery`.
The API and worker security-group rules are separate resources and are never touched.

## Risks to keep in mind
- The role reads EVERY clinic's rows (no Postgres RLS; tenant isolation is application code). Credential columns are withheld, PHI is not.
- A client can open a read-write transaction and create a TEMP table in its own session; it cannot write to any shared object.
- `pg_stat_statements` (a view in public) is readable; Postgres shows the role only its own statements.
