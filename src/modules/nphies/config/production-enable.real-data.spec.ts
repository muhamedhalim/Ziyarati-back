/**
 * NPHIES spec 020, tasks T170, T171, T172 — production enable and disable, against REAL Postgres.
 *
 * Needs a migrated Postgres reachable through `SeedDataSource` (`DATABASE_URL`), like the other `*.real-data.spec.ts`
 * files; all data is synthetic and removed in `afterAll`.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';
import {
  NPHIES_PRODUCTION_AUDIT,
  NphiesProductionEnableService,
} from './production-enable.service';

const LIC = 'https://example.invalid/synthetic-licence-system';
const DTO = { reasonCode: 'GO_LIVE', evidenceRefs: ['TICKET-1'] };

describe('NphiesProductionEnableService — real Postgres (T170-T172)', () => {
  let ds: DataSource;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const userIds: string[] = [];
  const savedVersion = process.env.APP_VERSION;
  let certified: string | undefined = 'v1.0.0-certified';
  let svc: NphiesProductionEnableService;
  let alice = '';
  let bob = '';
  let carol = '';

  const mkUser = async (tag: string) => {
    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active) VALUES ($1, $2, true) RETURNING id`,
      [`prod-${tag}-${suffix}@example.test`, `Platform ${tag}`],
    );
    userIds.push(u.id);
    return u.id as string;
  };

  const mkProfile = async (
    over: {
      env?: string;
      verified?: boolean;
      from?: string;
      until?: string;
    } = {},
  ) => {
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ('Prod enable', $1, $2, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [
        `prod-en-${randomUUID().slice(0, 8)}`,
        `pe-${randomUUID().slice(0, 8)}@example.test`,
      ],
    );
    tenantIds.push(t.id);
    const verified = over.verified ?? true;
    const [p] = await ds.query(
      `INSERT INTO nphies_provider_profiles
         ("tenantId", environment, licence_system, licence_value, display_name,
          licence_verified_at, licence_valid_from, licence_valid_until)
       VALUES ($1, $2, $3, $4, 'Synthetic clinic', $5, $6, $7) RETURNING id`,
      [
        t.id,
        over.env ?? 'production',
        LIC,
        `LIC-${randomUUID().slice(0, 8)}`,
        verified ? new Date() : null,
        verified ? (over.from ?? '2020-01-01') : null,
        verified ? (over.until ?? '2099-12-31') : null,
      ],
    );
    return { tenantId: t.id as string, profileId: p.id as string };
  };

  const flag = async (profileId: string) =>
    (
      await ds.query(
        `SELECT production_enabled FROM nphies_provider_profiles WHERE id = $1`,
        [profileId],
      )
    )[0].production_enabled as boolean;
  const events = async (profileId: string) =>
    (await ds.query(
      `SELECT action, "userId" AS user_id, new_values FROM audit_logs
        WHERE entity_type = 'NphiesProviderProfile' AND entity_id = $1 ORDER BY created_at,
          CASE action WHEN 'NPHIES_PROD_ENABLE_REQUESTED' THEN 0 WHEN 'NPHIES_PROD_ENABLE_APPROVED' THEN 1 ELSE 2 END, id`,
      [profileId],
    )) as Array<{ action: string; user_id: string; new_values: any }>;
  const refusedWith = async (p: Promise<unknown>, detail: string) => {
    await expect(p).rejects.toMatchObject({
      publicContext: {
        reason: 'NPHIES_PRODUCTION_ENABLE_REFUSED',
        detail,
      },
    });
  };

  beforeAll(async () => {
    ds = SeedDataSource.isInitialized
      ? SeedDataSource
      : await SeedDataSource.initialize();
    process.env.APP_VERSION = 'v1.0.0-certified';
    svc = new NphiesProductionEnableService(ds, {
      get: (k: string) =>
        k === 'NPHIES_CERTIFIED_VERSION' ? certified : undefined,
    } as never);
    alice = await mkUser('alice');
    bob = await mkUser('bob');
    carol = await mkUser('carol');
  });

  afterAll(async () => {
    if (savedVersion === undefined) delete process.env.APP_VERSION;
    else process.env.APP_VERSION = savedVersion;
    if (ds?.isInitialized) {
      await ds.query(`DELETE FROM audit_logs WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await ds.query(
        `DELETE FROM nphies_provider_profiles WHERE "tenantId" = ANY($1)`,
        [tenantIds],
      );
      await ds.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
      await ds.query(`DELETE FROM users WHERE id = ANY($1)`, [userIds]);
      await ds.destroy();
    }
  });

  beforeEach(() => {
    certified = 'v1.0.0-certified';
    process.env.APP_VERSION = 'v1.0.0-certified';
  });

  describe('gates (T171)', () => {
    it('refuses a profile that is not the production profile', async () => {
      const { profileId } = await mkProfile({ env: 'oba' });
      await refusedWith(
        svc.request(profileId, DTO, alice),
        'NOT_A_PRODUCTION_PROFILE',
      );
    });

    it('refuses an unverified licence, and a licence outside its recorded validity dates (OD-07)', async () => {
      const a = await mkProfile({ verified: false });
      await refusedWith(
        svc.request(a.profileId, DTO, alice),
        'LICENCE_NOT_VERIFIED',
      );
      const expired = await mkProfile({
        from: '2020-01-01',
        until: '2021-01-01',
      });
      await refusedWith(
        svc.request(expired.profileId, DTO, alice),
        'LICENCE_OUTSIDE_VALIDITY',
      );
      const future = await mkProfile({
        from: '2090-01-01',
        until: '2099-01-01',
      });
      await refusedWith(
        svc.request(future.profileId, DTO, alice),
        'LICENCE_OUTSIDE_VALIDITY',
      );
    });

    it('with no certified version recorded production enable is ALWAYS refused', async () => {
      const { profileId } = await mkProfile();
      certified = undefined;
      await refusedWith(
        svc.request(profileId, DTO, alice),
        'CERTIFIED_VERSION_NOT_RECORDED',
      );
      certified = '   ';
      await refusedWith(
        svc.request(profileId, DTO, alice),
        'CERTIFIED_VERSION_NOT_RECORDED',
      );
      expect(await events(profileId)).toEqual([]);
    });

    it('requires strict equality between the running and the certified version', async () => {
      const { profileId } = await mkProfile();
      process.env.APP_VERSION = 'v1.0.1';
      await refusedWith(
        svc.request(profileId, DTO, alice),
        'VERSION_NOT_CERTIFIED',
      );
      delete process.env.APP_VERSION;
      delete process.env.GIT_SHA;
      delete process.env.COMMIT_SHA;
      await refusedWith(
        svc.request(profileId, DTO, alice),
        'RUNNING_VERSION_UNRESOLVED',
      );
    });

    it('re-checks the gates at approval: a version that changed after the request blocks the flip', async () => {
      const { profileId } = await mkProfile();
      await svc.request(profileId, DTO, alice);
      process.env.APP_VERSION = 'v9.9.9';
      await refusedWith(svc.approve(profileId, bob), 'VERSION_NOT_CERTIFIED');
      expect(await flag(profileId)).toBe(false);
    });

    it('a new profile is OFF by default and a malformed or unknown id is a 404', async () => {
      const { profileId } = await mkProfile();
      expect(await flag(profileId)).toBe(false);
      await expect(svc.request('not-a-uuid', DTO, alice)).rejects.toMatchObject(
        {
          publicContext: { reason: 'NPHIES_PROFILE_NOT_FOUND' },
        },
      );
      await expect(svc.request(randomUUID(), DTO, alice)).rejects.toMatchObject(
        {
          publicContext: { reason: 'NPHIES_PROFILE_NOT_FOUND' },
        },
      );
    });
  });

  describe('two distinct approvers (T172, OD-08)', () => {
    it('a request alone never flips the flag; two distinct approvals do, and every step is an audit event', async () => {
      const { profileId } = await mkProfile();
      expect(await svc.request(profileId, DTO, alice)).toMatchObject({
        state: 'PENDING_APPROVAL',
        productionEnabled: false,
        approvals: 0,
      });
      expect(await flag(profileId)).toBe(false);
      expect(await svc.approve(profileId, bob)).toMatchObject({
        state: 'PENDING_APPROVAL',
        approvals: 1,
      });
      expect(await flag(profileId)).toBe(false);
      expect(await svc.approve(profileId, carol)).toMatchObject({
        state: 'ENABLED',
        productionEnabled: true,
        approvals: 2,
      });
      expect(await flag(profileId)).toBe(true);
      const e = await events(profileId);
      expect(e.map((x) => [x.action, x.user_id])).toEqual([
        [NPHIES_PRODUCTION_AUDIT.REQUESTED, alice],
        [NPHIES_PRODUCTION_AUDIT.APPROVED, bob],
        [NPHIES_PRODUCTION_AUDIT.APPROVED, carol],
        [NPHIES_PRODUCTION_AUDIT.ENABLED, carol],
      ]);
      expect(e[0].new_values).toEqual({
        reasonCode: 'GO_LIVE',
        evidenceRefs: ['TICKET-1'],
        approvalsRequired: 2,
      });
    });

    it('the initiator approving alone does not enable, and the same user approving twice is refused', async () => {
      const { profileId } = await mkProfile();
      await svc.request(profileId, DTO, alice);
      expect(await svc.approve(profileId, alice)).toMatchObject({
        state: 'PENDING_APPROVAL',
        approvals: 1,
      });
      expect(await flag(profileId)).toBe(false);
      await refusedWith(
        svc.approve(profileId, alice),
        'ALREADY_APPROVED_BY_THIS_USER',
      );
      expect(await flag(profileId)).toBe(false);
      // the initiator plus ONE other user is two distinct approvers
      expect(await svc.approve(profileId, bob)).toMatchObject({
        state: 'ENABLED',
      });
      expect(await flag(profileId)).toBe(true);
    });

    it('approving with no open request, or requesting twice, is refused', async () => {
      const { profileId } = await mkProfile();
      await refusedWith(svc.approve(profileId, bob), 'NO_OPEN_REQUEST');
      await svc.request(profileId, DTO, alice);
      await refusedWith(
        svc.request(profileId, DTO, carol),
        'REQUEST_ALREADY_OPEN',
      );
    });

    it('a profile that is already enabled refuses a new request', async () => {
      const { profileId } = await mkProfile();
      await svc.request(profileId, DTO, alice);
      await svc.approve(profileId, bob);
      await svc.approve(profileId, carol);
      await refusedWith(svc.request(profileId, DTO, alice), 'ALREADY_ENABLED');
    });

    it('two concurrent approvals by distinct users are serialised and exactly one run flips the flag', async () => {
      const { profileId } = await mkProfile();
      await svc.request(profileId, DTO, alice);
      const [a, b] = await Promise.all([
        svc.approve(profileId, bob),
        svc.approve(profileId, carol),
      ]);
      expect([a.state, b.state].sort()).toEqual([
        'ENABLED',
        'PENDING_APPROVAL',
      ]);
      expect(await flag(profileId)).toBe(true);
      const e = await events(profileId);
      expect(
        e.filter((x) => x.action === NPHIES_PRODUCTION_AUDIT.ENABLED),
      ).toHaveLength(1);
    });

    it('two concurrent approvals by the SAME user count once', async () => {
      const { profileId } = await mkProfile();
      await svc.request(profileId, DTO, alice);
      const results = await Promise.allSettled([
        svc.approve(profileId, bob),
        svc.approve(profileId, bob),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await flag(profileId)).toBe(false);
    });

    it('an approval that cannot be recorded does not enable: the event write is strict', async () => {
      const { profileId } = await mkProfile();
      await svc.request(profileId, DTO, alice);
      // an approver id that is not a user violates the audit FK, so the whole step rolls back
      await expect(svc.approve(profileId, randomUUID())).rejects.toBeDefined();
      expect(await flag(profileId)).toBe(false);
      expect((await events(profileId)).map((x) => x.action)).toEqual([
        NPHIES_PRODUCTION_AUDIT.REQUESTED,
      ]);
    });
  });

  describe('disable (T170)', () => {
    it('turns production off, records reason and evidence, and a later request starts a fresh cycle', async () => {
      const { profileId } = await mkProfile();
      await svc.request(profileId, DTO, alice);
      await svc.approve(profileId, bob);
      await svc.approve(profileId, carol);
      expect(
        await svc.disable(
          profileId,
          { reasonCode: 'KEY_COMPROMISE', evidenceRefs: ['INC-9'] },
          alice,
        ),
      ).toMatchObject({
        state: 'DISABLED',
        productionEnabled: false,
      });
      expect(await flag(profileId)).toBe(false);
      const last = (await events(profileId)).pop()!;
      expect(last).toMatchObject({
        action: NPHIES_PRODUCTION_AUDIT.DISABLED,
        user_id: alice,
      });
      expect(last.new_values).toEqual({
        reasonCode: 'KEY_COMPROMISE',
        evidenceRefs: ['INC-9'],
      });
      // re-enable needs a NEW request and two NEW approvals: the old approvals do not carry over
      await svc.request(profileId, DTO, alice);
      expect(await svc.approve(profileId, bob)).toMatchObject({
        state: 'PENDING_APPROVAL',
        approvals: 1,
      });
    });

    it('closes an open request, and is idempotent when nothing is on or pending', async () => {
      const { profileId } = await mkProfile();
      await svc.request(profileId, DTO, alice);
      await svc.approve(profileId, bob);
      await svc.disable(profileId, DTO, carol);
      await refusedWith(svc.approve(profileId, carol), 'NO_OPEN_REQUEST');
      const before = (await events(profileId)).length;
      expect(await svc.disable(profileId, DTO, carol)).toMatchObject({
        state: 'DISABLED',
      });
      expect((await events(profileId)).length).toBe(before);
    });
  });
});
