# P3 hygiene: stray secrets, default VPC, bastion (SEC-08, SEC-09, COST-02)

Facts below were read from AWS on 2026-11-14 (read-only). Every deletion is a **state-changing** step that needs the
owner's yes; none was run. Use the MFA operator role (`zt-production-operator`), not a long-lived key.

## 1. Two secrets that Terraform does not manage

| Secret | Last read (LastAccessedDate) | Last changed | Looks like |
|---|---|---|---|
| `Tap` | 2026-10-30 | 2026-10-18 | a manually created Tap key set from the first payments rollout |
| `zt/production/bootstrap-super-admin-password` | 2026-11-04 | 2026-10-09 | the one-time first-admin password |

Both use the default AWS-managed key, not the environment CMK, and neither is in a `terraform plan`.

**Decide, then act (one at a time):**

1. Find what still reads it: `aws cloudtrail lookup-events --lookup-attributes AttributeKey=ResourceName,AttributeValue=<name> --max-results 20`
   (events older than 90 days are not returned). Check that no task definition references it:
   `aws ecs describe-task-definition --task-definition zt-production-api --query 'taskDefinition.containerDefinitions[].secrets[].valueFrom'`.
2. If a reader exists: import it into Terraform with the CMK (`modules/secrets`), then rotate its value.
3. If nothing reads it: schedule deletion with a recovery window, never force-delete:
   `aws secretsmanager delete-secret --secret-id <name> --recovery-window-in-days 30` `[STATE-CHANGING]`.
   Undo within the window: `aws secretsmanager restore-secret --secret-id <name>`.
4. The bootstrap password: once the first admin has been created and changed their password, it has no purpose. Delete it as in step 3.

## 2. Default VPC (`vpc-06113002e589d2e36`)

Dependency check on 2026-11-14: 0 network interfaces, 0 instances, 0 NAT gateways, 0 VPC endpoints. Nothing uses it.
Why remove it: it has a public-subnet layout in every Availability Zone, so any resource launched without an explicit
VPC lands on the internet.

1. Re-run the four counts (`describe-network-interfaces`, `describe-instances`, `describe-nat-gateways`,
   `describe-vpc-endpoints` filtered by `vpc-id`); all must be 0.
2. Delete in this order `[STATE-CHANGING]`: the non-default security groups, the subnets, the internet gateway
   (detach first), then `aws ec2 delete-vpc --vpc-id vpc-06113002e589d2e36`.
3. Undo: `aws ec2 create-default-vpc` recreates an equivalent default VPC (new ids).

## 3. Bastion `zt-production-dbaccess`

Use the new switch instead of leaving it running (a stopped `t4g.nano` costs only its volume):

```bash
bash infra/scripts/db-access-power.sh start      # waits until SSM is Online
# ... open the tunnel per infra/runbooks/db-access.md ...
bash infra/scripts/db-access-power.sh stop       # refuses while a session is active
```

Terraform does not force the instance back on, so a stopped bastion does not show as drift. Stop it now if nobody
is using it: `bash infra/scripts/db-access-power.sh stop` `[STATE-CHANGING]`.

## 4. RDS CA bundle checksum

The `Dockerfile` now verifies the SHA-256 of the RDS CA bundle it downloads. When AWS rotates the bundle the image
build fails on purpose: confirm the change on the AWS RDS SSL page, then update `RDS_CA_BUNDLE_SHA256` in the
`Dockerfile`. The pin was taken from the AWS truststore on 2026-11-14 (trust on first use).
