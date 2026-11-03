# Human database access (DBeaver) over SSM

RDS stays private. Path: laptop -> SSM port forward -> `zt-production-dbaccess` (no inbound, no public IP) -> RDS :5432.
Terraform: `modules/db-access`, switched by `enable_db_access`. Credential: `zt/production/db-readonly` (read-only role).

## Apply (targeted — the full production root currently has unrelated drift, see the plan review)
```powershell
$env:TF_VAR_account_id = "270370109141"
terraform -chdir=infra/terraform/environments/production plan  -target="module.platform.module.db_access" -out db-access.tfplan
terraform -chdir=infra/terraform/environments/production apply db-access.tfplan
```

## One-time: create the role (admin password never leaves AWS tooling)
1. `python infra/scripts/db-readonly-setup.py --host <rds endpoint> --out $env:TEMP\ro` — writes the secret, emits a SCRAM verifier only.
2. Run `infra/runbooks/sql/db-readonly-role.sql` as `ziyarati_admin` with `-v verifier=<contents of readonly.verifier>`
   (through the tunnel from a client where the admin secret is already used by ops, or via the ops psql task).
3. Delete `$env:TEMP\ro`.
Re-run the SQL after migrations add tables (new tables are not auto-granted).

## Connect
```powershell
$id = (terraform -chdir=infra/terraform/environments/production output -json db_access | ConvertFrom-Json).instance_id
aws ssm start-session --region eu-central-1 --target $id `
  --document-name AWS-StartPortForwardingSessionToRemoteHost `
  --parameters '{"host":["zt-production-pg.cj6ci86wm85b.eu-central-1.rds.amazonaws.com"],"portNumber":["5432"],"localPortNumber":["15432"]}'
```
DBeaver: host `127.0.0.1`, port `15432`, db `ziyarati`, user `ziyarati_readonly`, password from
`aws secretsmanager get-secret-value --secret-id zt/production/db-readonly --query SecretString --output text` (copy `password`; do not paste into chat).
SSL: mode `require` (RDS enforces `rds.force_ssl`).

## Stop
Ctrl+C the tunnel, close DBeaver, then `aws ec2 stop-instances --region eu-central-1 --instance-ids $id`
(start it again before the next session; the SSM agent re-registers in about a minute).
