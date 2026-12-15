// P1-4 (specs/023): data checks for AWS Backup restore testing.
//
// EventBridge sends "Restore Job State Change" (COMPLETED). For a restore job created by OUR restore
// testing plan, this function runs the restore-validator ECS task (modules/ecs) with PGHOST set to the
// RESTORED instance, waits for it (bounded), and reports the result with PutRestoreValidationResult.
// AWS Backup deletes the restored instance after the validation window either way.
//
// Never touches production. It refuses a restored resource whose identifier is the production
// instance's, and the task refuses the production endpoint as well.
// A FAILED validation also throws, so the Lambda Errors alarm pages.
// Uses only the AWS SDK v3 that ships with the Node.js runtime: no bundled dependencies.
// The SDK is loaded lazily, so the logic (makeHandler) can be tested offline with fake clients.
async function loadAws() {
  const [b, r, e] = await Promise.all([
    import('@aws-sdk/client-backup'),
    import('@aws-sdk/client-rds'),
    import('@aws-sdk/client-ecs'),
  ]);
  return {
    backup: new b.BackupClient({}),
    rds: new r.RDSClient({}),
    ecs: new e.ECSClient({}),
    C: {
      DescribeRestoreJob: b.DescribeRestoreJobCommand,
      PutRestoreValidationResult: b.PutRestoreValidationResultCommand,
      DescribeDBInstances: r.DescribeDBInstancesCommand,
      RunTask: e.RunTaskCommand,
      DescribeTasks: e.DescribeTasksCommand,
    },
  };
}

export function identifierFromArn(arn) {
  // arn:aws:rds:<region>:<account>:db:<identifier>
  const parts = String(arn || '').split(':');
  return parts.length === 7 && parts[2] === 'rds' && parts[5] === 'db' ? parts[6] : null;
}

export function makeHandler({ backup, rds, ecs, C, env = process.env, pollMs = 15_000 }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitAvailable(identifier, deadline) {
    for (;;) {
      const out = await rds.send(new C.DescribeDBInstances({ DBInstanceIdentifier: identifier }));
      const db = out.DBInstances?.[0];
      if (db?.DBInstanceStatus === 'available' && db.Endpoint?.Address) return db;
      if (Date.now() > deadline) throw new Error(`restored instance ${identifier} not available in time (status ${db?.DBInstanceStatus})`);
      await sleep(pollMs);
    }
  }

  async function runValidator(host, deadline) {
    const run = await ecs.send(new C.RunTask({
      cluster: env.CLUSTER_ARN,
      taskDefinition: env.TASK_DEFINITION_ARN,
      launchType: 'FARGATE',
      startedBy: 'restore-validation',
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: JSON.parse(env.SUBNET_IDS),
          securityGroups: JSON.parse(env.SECURITY_GROUP_IDS),
          assignPublicIp: 'DISABLED',
        },
      },
      overrides: { containerOverrides: [{ name: 'validator', environment: [{ name: 'PGHOST', value: host }] }] },
    }));
    const task = run.tasks?.[0];
    if (!task) throw new Error(`RunTask started nothing: ${JSON.stringify(run.failures ?? [])}`);
    for (;;) {
      await sleep(pollMs);
      const d = await ecs.send(new C.DescribeTasks({ cluster: env.CLUSTER_ARN, tasks: [task.taskArn] }));
      const t = d.tasks?.[0];
      if (t?.lastStatus === 'STOPPED') {
        const c = t.containers?.find((x) => x.name === 'validator');
        return { taskId: task.taskArn.split('/').pop(), exitCode: c?.exitCode, reason: c?.reason || t.stoppedReason };
      }
      if (Date.now() > deadline) throw new Error(`validator task ${task.taskArn} still running at the deadline`);
    }
  }

  return async (event, context) => {
    const jobId = event?.detail?.restoreJobId;
    if (!jobId) return { skipped: 'no restoreJobId' };

    const job = await backup.send(new C.DescribeRestoreJob({ RestoreJobId: jobId }));
    if (job.CreatedBy?.RestoreTestingPlanArn !== env.RESTORE_TESTING_PLAN_ARN) return { skipped: 'not this restore testing plan' };
    if (job.ResourceType !== 'RDS' || job.Status !== 'COMPLETED') return { skipped: `${job.ResourceType} ${job.Status}` };

    const report = (status, message) =>
      backup.send(new C.PutRestoreValidationResult({
        RestoreJobId: jobId,
        ValidationStatus: status,
        ValidationStatusMessage: String(message).slice(0, 1000),
      }));

    // Leave a minute to report before the Lambda timeout.
    const deadline = Date.now() + context.getRemainingTimeInMillis() - 60_000;
    let outcome;
    try {
      const identifier = identifierFromArn(job.CreatedResourceArn);
      if (!identifier) throw new Error(`unexpected created resource ${job.CreatedResourceArn}`);
      if (identifier === env.PRODUCTION_DB_IDENTIFIER) throw new Error('the restored resource is the production instance: refusing');
      const db = await waitAvailable(identifier, deadline);
      // A copy that is not encrypted at rest would mean the backup chain lost its KMS protection: fail.
      if (db.StorageEncrypted !== true) throw new Error(`restored instance ${identifier} is not encrypted at rest`);
      // Readiness finalization (2026-12-15): encrypted with the EXPECTED customer-managed key, not just "a" key.
      // A copy under another key (an AWS-managed key, or one this account cannot control) breaks the
      // key-deletion and key-policy controls the patient data relies on.
      if (env.EXPECTED_KMS_KEY_ARN && db.KmsKeyId !== env.EXPECTED_KMS_KEY_ARN) {
        throw new Error(`restored instance ${identifier} is encrypted with ${db.KmsKeyId ?? 'an unreported key'}, not the expected customer-managed key ${env.EXPECTED_KMS_KEY_ARN}`);
      }
      const r = await runValidator(db.Endpoint.Address, deadline);
      outcome = r.exitCode === 0
        ? { status: 'SUCCESSFUL', message: `data checks passed; storage encrypted (${db.KmsKeyId ?? 'key not reported'}) (task ${r.taskId}; logs in ${env.LOG_GROUP})` }
        : { status: 'FAILED', message: `data checks failed: exit ${r.exitCode ?? 'none'} ${r.reason ?? ''} (task ${r.taskId}; logs in ${env.LOG_GROUP})` };
    } catch (err) {
      outcome = { status: 'FAILED', message: `validator error: ${err?.message ?? err}` };
    }
    await report(outcome.status, outcome.message);
    console.log(JSON.stringify({ restoreJobId: jobId, ...outcome }));
    if (outcome.status !== 'SUCCESSFUL') throw new Error(outcome.message);
    return outcome;
  };
}

let live;
export const handler = async (event, context) => {
  live ??= makeHandler(await loadAws());
  return live(event, context);
};
