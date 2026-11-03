# Runs the CATALOG-ONLY pre-flight (infra/runbooks/sql/db-readonly-preflight.sql) through the existing
# break-glass ops task `zt-production-psql`. The task already carries the admin credential from the RDS
# master secret (injected by ECS, never in the override). The override holds only the SQL text, which
# contains no data and no secret. PGOPTIONS forces a read-only session, whatever the SQL says.
# Needs no new infrastructure, so it can run before or after the bastion exists.
#
#   powershell -File infra\scripts\db-preflight-task.ps1

param([string]$SqlName = "db-readonly-preflight.sql")
$ErrorActionPreference = "Stop"
$region  = "eu-central-1"
$cluster = "zt-production"
if ($SqlName -notin @("db-readonly-preflight.sql", "db-ownership-inspect.sql")) { throw "only the reviewed catalog-only scripts may run here" }
$sqlFile = Join-Path $PSScriptRoot "..\runbooks\sql\$SqlName"

$sql = (Get-Content $sqlFile -Raw) -replace "`r", ""
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($sql))
$cmd = "echo $b64 | base64 -d > /tmp/catalog.sql && psql -v ON_ERROR_STOP=1 -f /tmp/catalog.sql"
$ov  = @{ containerOverrides = @(@{
    name        = "psql"
    command     = @("sh", "-c", $cmd)
    environment = @(@{ name = "PGOPTIONS"; value = "-c default_transaction_read_only=on" })
}) } | ConvertTo-Json -Depth 6 -Compress
$net = '{"awsvpcConfiguration":{"subnets":["subnet-07e4545a8df19d665","subnet-04f4b1db6668c1baa","subnet-0e9a9e92b5f69b451"],"securityGroups":["sg-06449ff5618aaad5c"],"assignPublicIp":"DISABLED"}}'

$ovFile  = Join-Path $env:TEMP "zt-preflight-ov.json"
$netFile = Join-Path $env:TEMP "zt-preflight-net.json"
[IO.File]::WriteAllText($ovFile, $ov)
[IO.File]::WriteAllText($netFile, $net)
try {
    $arn = aws ecs run-task --region $region --cluster $cluster --launch-type FARGATE `
        --task-definition zt-production-psql --network-configuration "file://$($netFile -replace '\\','/')" `
        --overrides "file://$($ovFile -replace '\\','/')" --query "tasks[0].taskArn" --output text
    if (-not $arn -or $arn -eq "None") { throw "run-task did not start a task" }
    $id = ($arn -split "/")[-1]
    "task $id started; waiting"
    aws ecs wait tasks-stopped --region $region --cluster $cluster --tasks $id
    "exit code: " + (aws ecs describe-tasks --region $region --cluster $cluster --tasks $id --query "tasks[0].containers[0].exitCode" --output text)
    aws logs get-log-events --region $region --log-group-name /ziyaratech/production/ops --log-stream-name "ops/psql/$id" --query "events[].message" --output text
} finally {
    Remove-Item $ovFile, $netFile -ErrorAction SilentlyContinue
}
