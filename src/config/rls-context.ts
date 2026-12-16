import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// A value import: Nest resolves the injected DataSource from its runtime type.
import { DataSource } from 'typeorm';
import type {
  BeforeQueryEvent,
  EntitySubscriberInterface,
  QueryRunner,
  TransactionCommitEvent,
  TransactionRollbackEvent,
} from 'typeorm';

import {
  getCurrentRequestRoute,
  getRlsContext,
  type RlsContext,
} from '../core/tenant-context/tenant-context.service';
import { MetricsService } from '../metrics/metrics.service';

/**
 * Row-level security, PHASE 0: context plumbing (docs/ADR_RLS_ROLLOUT.md).
 *
 * With `DB_RLS_CONTEXT=on`, every statement the app sends runs with two
 * Postgres settings that say whose data it is:
 *   - `app.tenant_id`  the authenticated (or job-restored) tenant, or '';
 *   - `app.rls_scope`  'platform' / 'public' for code that reads across
 *     clinics on purpose (`withRlsScope`, or a super admin), or ''.
 * Both come from the tenant-context store only, never from a header or body.
 *
 * NO POLICY READS THEM YET, so no query result changes. Phase 0 exists to
 * prove two things before any policy is written: the cost (one extra round
 * trip only when the setting on a pooled connection must change), and that
 * no statement on a sensitive table runs without a tenant (the
 * `rls_unscoped_statements_total` counter must stay at zero).
 *
 * HOW THE VALUE STAYS CORRECT on a pooled connection:
 *   - outside a transaction the value is set for the SESSION, and the hook
 *     remembers it per connection, so it is re-sent only when it changes.
 *     Every statement passes through the hook, so a connection reused by
 *     another tenant is always re-set before its first statement;
 *   - inside a TypeORM transaction it is set TRANSACTION-LOCAL, so it
 *     disappears at COMMIT/ROLLBACK and never outlives the transaction;
 *   - a transaction-control statement the app sends as raw SQL (or a
 *     ROLLBACK TO SAVEPOINT) makes the remembered value unknown, so the next
 *     statement sets it again. A setting rolled back with its transaction can
 *     therefore never be mistaken for the current one.
 * Transaction-control statements themselves are never preceded by a set:
 * `SET TRANSACTION ISOLATION LEVEL` must be the first statement of its
 * transaction.
 */

export const RLS_TENANT_SETTING = 'app.tenant_id';
export const RLS_SCOPE_SETTING = 'app.rls_scope';

/**
 * The phase-1 pilot set: every tenant-owned table the classification registry
 * holds ONLY as D3/D4 (sensitive identifiers / health), so the set is derived,
 * not hand-picked. `rls-pilot-tables.spec.ts` (data-governance) fails when the
 * registry and this list disagree.
 */
export const RLS_PILOT_TABLES: readonly string[] = [
  'appointment_notes',
  'clinical_encounters',
  'clinical_entries',
  'clinical_entry_revisions',
  'customer_files',
  'customer_notes',
  'customer_profiles',
  'file_uploads',
  'message_attachments',
  'nphies_claim_diagnoses',
  'nphies_communications',
  'nphies_supporting_info',
];

const SET_SQL = `SELECT set_config('${RLS_TENANT_SETTING}', $1, $3::boolean), set_config('${RLS_SCOPE_SETTING}', $2, $3::boolean)`;

const TX_CONTROL =
  /^\s*(START\s+TRANSACTION|BEGIN|SET\s+TRANSACTION|SAVEPOINT|RELEASE|ROLLBACK|COMMIT|ABORT|END)\b/i;

const PILOT_TABLE_RE = new RegExp(
  `(?:^|[^a-z0-9_])(${RLS_PILOT_TABLES.join('|')})(?:[^a-z0-9_]|$)`,
  'i',
);

/** A value that never equals a real key: the setting on the connection is not known. */
const UNKNOWN = '\u0000unknown';

/** The one string the hook compares; '' parts mean "not set". */
export function rlsKey(ctx: RlsContext): string {
  return `${ctx.tenantId ?? ''}|${ctx.scope ?? ''}`;
}

/** The pilot table a statement names, or `null`. */
export function pilotTableIn(sql: string): string | null {
  const m = PILOT_TABLE_RE.exec(sql);
  return m ? m[1].toLowerCase() : null;
}

export function rlsContextEnabled(raw: string | undefined): boolean {
  return (raw ?? '').trim().toLowerCase() === 'on';
}

/** What is known about one pooled connection's settings. */
interface ConnectionState {
  /** The session-level value, or UNKNOWN. */
  session: string;
  /** The transaction-local value; `null` = none (the session value applies). */
  local: string | null;
}

/** The pg client a TypeORM Postgres query runner holds while connected. */
interface PgClientLike {
  query(sql: string, params: unknown[]): Promise<unknown>;
}

type RunnerLike = QueryRunner & { databaseConnection?: PgClientLike };

export interface RlsContextHooks {
  /** Defaults to the tenant-context store. A seam for tests. */
  read?: () => RlsContext;
  onSet?: (mode: 'session' | 'local') => void;
  onUnscoped?: (table: string, sql: string) => void;
}

export class RlsContextSubscriber implements EntitySubscriberInterface {
  private readonly states = new WeakMap<object, ConnectionState>();
  private readonly read: () => RlsContext;

  constructor(private readonly hooks: RlsContextHooks = {}) {
    this.read = hooks.read ?? getRlsContext;
  }

  async beforeQuery(event: BeforeQueryEvent): Promise<void> {
    const runner = event.queryRunner as RunnerLike;
    const client = runner.databaseConnection;
    if (!client) return;
    const state = this.stateOf(client);

    if (TX_CONTROL.test(event.query)) {
      // Raw transaction control: whatever we remembered may be rolled back.
      if (!runner.isTransactionActive) state.session = UNKNOWN;
      return;
    }

    const ctx = this.read();
    if (!ctx.tenantId && !ctx.scope) {
      const table = pilotTableIn(event.query);
      if (table) this.hooks.onUnscoped?.(table, event.query);
    }

    const key = rlsKey(ctx);
    const inTx = runner.isTransactionActive;
    const effective =
      inTx && state.local !== null ? state.local : state.session;
    if (effective === key) return;

    await client.query(SET_SQL, [ctx.tenantId ?? '', ctx.scope ?? '', inTx]);
    if (inTx) state.local = key;
    else state.session = key;
    this.hooks.onSet?.(inTx ? 'local' : 'session');
  }

  afterTransactionCommit(event: TransactionCommitEvent): void {
    this.endOfTransaction(event.queryRunner as RunnerLike);
  }

  afterTransactionRollback(event: TransactionRollbackEvent): void {
    this.endOfTransaction(event.queryRunner as RunnerLike);
  }

  /**
   * At the outermost COMMIT/ROLLBACK the local value is gone. A savepoint
   * release or rollback leaves the transaction open; a rollback to a savepoint
   * may have undone the local set, so it becomes unknown.
   */
  private endOfTransaction(runner: RunnerLike): void {
    const client = runner.databaseConnection;
    if (!client) return;
    const state = this.stateOf(client);
    state.local = runner.isTransactionActive ? UNKNOWN : null;
  }

  private stateOf(client: object): ConnectionState {
    let state = this.states.get(client);
    if (!state) {
      state = { session: UNKNOWN, local: null };
      this.states.set(client, state);
    }
    return state;
  }
}

/** Adds the hook to a live DataSource once. Returns whether it was added. */
export function installRlsContext(
  dataSource: DataSource,
  hooks: RlsContextHooks = {},
): boolean {
  const subscribers = dataSource.subscribers as EntitySubscriberInterface[];
  if (subscribers.some((s) => s instanceof RlsContextSubscriber)) return false;
  subscribers.push(new RlsContextSubscriber(hooks));
  return true;
}

/**
 * Installs the hook in the API and the worker when `DB_RLS_CONTEXT=on`.
 * An unscoped statement on a pilot table is counted every time, and logged
 * once per table and route per process (the route names the path to fix).
 */
@Injectable()
export class RlsContextInstaller implements OnModuleInit {
  private readonly logger = new Logger('RlsContext');
  private readonly logged = new Set<string>();

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
  ) {}

  onModuleInit(): void {
    if (!rlsContextEnabled(this.config.get<string>('DB_RLS_CONTEXT'))) return;
    installRlsContext(this.dataSource, {
      onSet: (mode) => this.metrics.recordRlsContextSet(mode),
      onUnscoped: (table) => {
        this.metrics.recordRlsUnscopedStatement(table);
        const route = getCurrentRequestRoute() ?? '(no request)';
        const key = `${table}|${route}`;
        if (this.logged.has(key)) return;
        this.logged.add(key);
        this.logger.warn(
          `[rls] statement on ${table} ran without a tenant or scope (route ${route})`,
        );
      },
    });
    this.logger.log(
      'RLS context hook installed (phase 0: settings only, no policies)',
    );
  }
}
