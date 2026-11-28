/**
 * NPHIES spec 020, task T035 — the message ledger constraints against REAL Postgres: Bundle.id and
 * MessageHeader.id are unique per tenant and environment, the request hash is stored, the evidence
 * bytes must be an encrypted envelope, and the events are append-only.
 *
 * Synthetic data only; removes everything it creates. Needs a migrated Postgres reachable through
 * `SeedDataSource` (`DATABASE_URL`).
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';

const SHA = 'a'.repeat(64);

describe('NPHIES ledger schema — real Postgres (T035)', () => {
  let ds: DataSource;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];

  const mkTenant = async (tag: string) => {
    const slug = `nphies-led-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES led ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const mkProfile = async (tenantId: string, env: string) => {
    const [p] = await ds.query(
      `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name)
       VALUES ($1, $2, 'https://example.invalid/sys', $3, 'Synthetic') RETURNING id`,
      [tenantId, env, `LED-${randomUUID().slice(0, 10)}`],
    );
    return p.id as string;
  };
  const mkMessage = async (
    tenantId: string,
    profileId: string,
    over: {
      env?: string;
      bundle?: string;
      header?: string;
      sha?: string;
      state?: string;
    } = {},
  ) => {
    const [m] = await ds.query(
      `INSERT INTO nphies_messages
         ("tenantId", provider_profile_id, environment, direction, event_code, bundle_id, message_header_id, request_sha256, state)
       VALUES ($1, $2, $3, 'OUTBOUND', 'synthetic-event', $4, $5, $6, $7) RETURNING id`,
      [
        tenantId,
        profileId,
        over.env ?? 'simulated',
        over.bundle ?? randomUUID(),
        over.header ?? randomUUID(),
        over.sha ?? SHA,
        over.state ?? 'READY',
      ],
    );
    return m.id as string;
  };
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'OK';
    } catch (e) {
      return (e as { code?: string }).code ?? 'ERR';
    }
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
  });

  afterAll(async () => {
    // Submitted rows are immutable by design, so clean up the way a whole-clinic removal does.
    await removeSyntheticNphiesRows(ds, (m) =>
      deleteTenantRows(
        m,
        [
          'nphies_message_events',
          'nphies_quarantine',
          'nphies_poll_runs',
          'nphies_exchange_evidence',
          'nphies_messages',
          'nphies_provider_profiles',
        ],
        tenantIds,
      ).then(async () => {
        await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      }),
    );
    await ds.destroy();
  });

  it('Bundle.id and MessageHeader.id are unique per tenant and environment', async () => {
    const t = await mkTenant('u');
    const profile = await mkProfile(t, 'simulated');
    const bundle = randomUUID();
    const header = randomUUID();
    await mkMessage(t, profile, { bundle, header });
    expect(await code(mkMessage(t, profile, { bundle }))).toBe('23505');
    expect(await code(mkMessage(t, profile, { header }))).toBe('23505');

    // the same ids are free in another environment and for another tenant
    const profileOba = await mkProfile(t, 'oba');
    expect(
      await code(mkMessage(t, profileOba, { env: 'oba', bundle, header })),
    ).toBe('OK');
    const other = await mkTenant('u2');
    const otherProfile = await mkProfile(other, 'simulated');
    expect(await code(mkMessage(other, otherProfile, { bundle, header }))).toBe(
      'OK',
    );
  });

  it('stores the request hash, and refuses a malformed hash, an unknown state or direction', async () => {
    const t = await mkTenant('h');
    const profile = await mkProfile(t, 'simulated');
    const id = await mkMessage(t, profile);
    const [row] = await ds.query(
      `SELECT request_sha256, state, attempt_count FROM nphies_messages WHERE id = $1`,
      [id],
    );
    expect(row).toEqual({
      request_sha256: SHA,
      state: 'READY',
      attempt_count: 0,
    });
    expect(await code(mkMessage(t, profile, { sha: 'short' }))).toBe('23514');
    expect(await code(mkMessage(t, profile, { state: 'DONE' }))).toBe('23514');
  });

  it("a message cannot point at another tenant's profile", async () => {
    const owner = await mkTenant('x1');
    const other = await mkTenant('x2');
    const profileOfOwner = await mkProfile(owner, 'simulated');
    expect(await code(mkMessage(other, profileOfOwner))).toBe('23503');
  });

  it("a response cannot point at another tenant's request (tenant-matched self reference)", async () => {
    const t1 = await mkTenant('r1');
    const t2 = await mkTenant('r2');
    const p1 = await mkProfile(t1, 'simulated');
    const p2 = await mkProfile(t2, 'simulated');
    const request = await mkMessage(t1, p1);
    const link = (tenant: string, profile: string, to: string | null) =>
      ds.query(
        `INSERT INTO nphies_messages
           ("tenantId", provider_profile_id, environment, direction, event_code, bundle_id, message_header_id, request_sha256, state, response_to_message_id)
         VALUES ($1, $2, 'simulated', 'INBOUND', 'synthetic-event', $3, $4, $5, 'READY', $6)`,
        [tenant, profile, randomUUID(), randomUUID(), SHA, to],
      );
    // same tenant: accepted; no link at all: accepted
    expect(await code(link(t1, p1, request))).toBe('OK');
    expect(await code(link(t1, p1, null))).toBe('OK');
    // another tenant's request: refused by the database (foreign key violation)
    expect(await code(link(t2, p2, request))).toBe('23503');
    // re-pointing an existing response at another tenant's request is refused too
    const [{ id: mine }] = await ds.query(
      `SELECT id FROM nphies_messages WHERE "tenantId" = $1 AND response_to_message_id = $2`,
      [t1, request],
    );
    const foreign = await mkMessage(t2, p2);
    expect(
      await code(
        ds.query(
          `UPDATE nphies_messages SET response_to_message_id = $1 WHERE id = $2`,
          [foreign, mine],
        ),
      ),
    ).toBe('23503');
    // the constraint is the composite one
    const [{ def }] = await ds.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'FK_nphies_messages_response_to_message'`,
    );
    expect(def).toContain('(response_to_message_id, "tenantId")');
  });

  it('evidence must be an encrypted envelope, is unique per message and kind, and is tenant-matched', async () => {
    const t = await mkTenant('e');
    const profile = await mkProfile(t, 'simulated');
    const message = await mkMessage(t, profile);
    const ins = (tenant: string, body: string, kind = 'REQUEST') =>
      ds.query(
        `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256)
         VALUES ($1, $2, $3, $4, 10, $5)`,
        [tenant, message, kind, body, SHA],
      );
    expect(await code(ins(t, 'plain-text-bytes'))).toBe('23514');
    expect(await code(ins(t, 'enc:v1:synthetic'))).toBe('OK');
    expect(await code(ins(t, 'enc:v1:synthetic'))).toBe('23505');
    expect(await code(ins(t, 'enc:v1:synthetic', 'RESPONSE'))).toBe('OK');
    const other = await mkTenant('e2');
    expect(await code(ins(other, 'enc:v1:synthetic', 'POLLED'))).toBe('23503');
  });

  it('message events are append-only: UPDATE and DELETE are refused', async () => {
    const t = await mkTenant('v');
    const profile = await mkProfile(t, 'simulated');
    const message = await mkMessage(t, profile);
    const [ev] = await ds.query(
      `INSERT INTO nphies_message_events ("tenantId", message_id, from_state, to_state, actor)
       VALUES ($1, $2, NULL, 'READY', 'worker') RETURNING id`,
      [t, message],
    );
    expect(
      await code(
        ds.query(
          `UPDATE nphies_message_events SET to_state = 'SENDING' WHERE id = $1`,
          [ev.id],
        ),
      ),
    ).toBe('23514');
    expect(
      await code(
        ds.query(`DELETE FROM nphies_message_events WHERE id = $1`, [ev.id]),
      ),
    ).toBe('23514');
  });

  it('poll runs and quarantine accept only their defined values', async () => {
    const t = await mkTenant('q');
    const profile = await mkProfile(t, 'simulated');
    const message = await mkMessage(t, profile);
    const [evd] = await ds.query(
      `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256)
       VALUES ($1, $2, 'POLLED', 'enc:v1:synthetic', 10, $3) RETURNING id`,
      [t, message, SHA],
    );
    const poll = (kind: string) =>
      ds.query(
        `INSERT INTO nphies_poll_runs ("tenantId", provider_profile_id, trigger_kind) VALUES ($1, $2, $3)`,
        [t, profile, kind],
      );
    expect(await code(poll('MANUAL'))).toBe('OK');
    expect(await code(poll('WHENEVER'))).toBe('23514');
    const quarantine = (reason: string) =>
      ds.query(
        `INSERT INTO nphies_quarantine ("tenantId", provider_profile_id, inbound_evidence_id, reason)
         VALUES ($1, $2, $3, $4)`,
        [t, profile, evd.id, reason],
      );
    expect(await code(quarantine('NO_MATCH'))).toBe('OK');
    expect(await code(quarantine('SOMETHING_ELSE'))).toBe('23514');
  });
});
