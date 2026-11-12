/**
 * Storage ledger operator tool (SUB-09) —
 *   node dist/src/storage-ledger.js <command> [options]
 *
 *   verify    Compare the ledger with the bucket for every clinic (or --tenant <id>) and print a
 *             discrepancy report. READ-ONLY. Exit 1 when any discrepancy exists.
 *   backfill  Bring objects that already exist in the bucket into the ledger. DRY RUN unless --apply.
 *             Idempotent (a known object is skipped) and RESUMABLE (--state-file <path> records the
 *             clinic and S3 page reached; re-run the same command to continue).
 *   sweep     Resolve reservations left by an interrupted upload against the bucket.
 *   repair    verify + fix: add missing objects, drop objects no longer in the bucket, correct sizes,
 *             re-derive the running total. DRY RUN unless --apply.
 *
 * Options: --tenant <id> · --apply · --state-file <path> · --older-than-minutes <n> (sweep, default 10)
 *
 * Run it as a ONE-OFF task with the API task definition (same env, database, bucket). It writes ONLY
 * the two ledger tables; it never touches an object. It prints counts, ids and keys, never contents.
 * Needs `s3:ListBucket` on the uploads bucket (and `s3:GetObject` metadata for `sweep`).
 */
import 'dotenv/config';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ConfigService } from '@nestjs/config';

import dataSource from './config/data-source';
import { validate } from './config/env.validation';
import { StorageLedgerReconcileService } from './modules/storage/storage-ledger-reconcile.service';
import { StorageLedgerService } from './modules/storage/storage-ledger.service';
import { StorageService } from './modules/storage/storage.service';

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const i = process.argv.findIndex(
    (a) => a === `--${name}` || a.startsWith(prefix),
  );
  if (i === -1) return undefined;
  const a = process.argv[i];
  return a.startsWith(prefix) ? a.slice(prefix.length) : process.argv[i + 1];
}

interface BackfillState {
  /** Last clinic fully processed. */
  afterTenantId?: string;
  /** The clinic in progress and the S3 page to resume from. */
  current?: { tenantId: string; resumeToken: string };
  totals: {
    tenants: number;
    objects: number;
    bytes: number;
    newObjects: number;
    newBytes: number;
  };
}

function loadState(path?: string): BackfillState {
  const fresh: BackfillState = {
    totals: { tenants: 0, objects: 0, bytes: 0, newObjects: 0, newBytes: 0 },
  };
  if (!path || !existsSync(path)) return fresh;
  return {
    ...fresh,
    ...(JSON.parse(readFileSync(path, 'utf8')) as BackfillState),
  };
}

const print = (value: unknown) =>
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

async function main(): Promise<number> {
  const command = process.argv[2];
  const apply = process.argv.includes('--apply');
  const only = arg('tenant');
  const stateFile = arg('state-file');
  if (!['verify', 'backfill', 'sweep', 'repair'].includes(command ?? '')) {
    process.stderr.write(
      'usage: storage-ledger <verify|backfill|sweep|repair> [--tenant <id>] [--apply] [--state-file <path>] [--older-than-minutes <n>]\n',
    );
    return 1;
  }

  const config = new ConfigService(
    validate(process.env as Record<string, unknown>),
  );
  await dataSource.initialize();
  try {
    const ledger = new StorageLedgerService(dataSource);
    const storage = new StorageService(config, undefined, ledger);
    const rec = new StorageLedgerReconcileService(dataSource, ledger, storage);

    if (command === 'sweep') {
      const minutes = Number(arg('older-than-minutes') ?? 10);
      const out = await rec.sweepReservations(minutes * 60_000);
      print(out);
      return 0;
    }

    if (command === 'backfill') {
      const state = loadState(stateFile);
      const save = () => {
        if (stateFile) writeFileSync(stateFile, JSON.stringify(state, null, 2));
      };
      let tenants: string[];
      if (only) tenants = [only];
      else {
        // Clinics are processed in id order, so the interrupted clinic (if any) is the first one after
        // the last finished clinic: listing from `afterTenantId` resumes at it.
        tenants = [];
        let after = state.afterTenantId;
        for (;;) {
          const batch = await rec.tenantIds(after);
          if (batch.length === 0) break;
          tenants.push(...batch);
          after = batch[batch.length - 1];
        }
      }
      for (const tenantId of tenants) {
        const resumeToken =
          state.current?.tenantId === tenantId
            ? state.current.resumeToken
            : undefined;
        const r = await rec.backfillTenant(tenantId, {
          apply,
          resumeToken,
          onPage: (token) => {
            state.current = token
              ? { tenantId, resumeToken: token }
              : undefined;
            save();
          },
        });
        state.afterTenantId = tenantId;
        state.current = undefined;
        state.totals.tenants += 1;
        state.totals.objects += r.scannedObjects;
        state.totals.bytes += r.scannedBytes;
        state.totals.newObjects += r.newObjects;
        state.totals.newBytes += r.newBytes;
        save();
        if (r.scannedObjects > 0) print(r);
      }
      print({ done: true, apply, ...state.totals });
      if (!apply)
        process.stdout.write(
          'Dry run - nothing was written. Re-run with --apply to add these objects to the ledger.\n',
        );
      return 0;
    }

    // verify / repair
    const repair = command === 'repair' && apply;
    const ids: string[] = [];
    if (only) ids.push(only);
    else {
      let after: string | undefined;
      for (;;) {
        const batch = await rec.tenantIds(after);
        if (batch.length === 0) break;
        ids.push(...batch);
        after = batch[batch.length - 1];
      }
    }
    let bad = 0;
    const summary = {
      tenants: 0,
      ok: 0,
      discrepancies: 0,
      s3Bytes: 0,
      ledgerBytes: 0,
    };
    for (const tenantId of ids) {
      const r = await rec.reconcileTenant(tenantId, repair);
      summary.tenants += 1;
      summary.s3Bytes += r.s3Bytes;
      summary.ledgerBytes += r.ledgerBytes;
      if (r.ok) summary.ok += 1;
      else {
        bad += 1;
        summary.discrepancies += 1;
      }
      if (!r.ok || r.s3Objects > 0) print(r);
    }
    const unknown = only ? [] : await rec.unknownPrefixes();
    print({ summary, unknownBucketPrefixes: unknown, repaired: repair });
    if (command === 'repair' && !apply)
      process.stdout.write(
        'Dry run - nothing was changed. Re-run with --apply to repair.\n',
      );
    return bad === 0 && unknown.length === 0 ? 0 : 1;
  } finally {
    await dataSource.destroy();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(
      `storage-ledger failed: ${(err as Error)?.message ?? String(err)}\n`,
    );
    process.exit(1);
  },
);
