import { randomBytes } from 'node:crypto';
import { ConfigService } from '@nestjs/config';

import { EncryptionService } from '../common/crypto/encryption.service';
import { KnowledgeContentCipher } from '../modules/ai/knowledge/knowledge-content-cipher.service';
import {
  formatUpgradeReport,
  parseUpgradeArgs,
  upgradeKnowledgeTemplates,
} from './knowledge-template-upgrade';

const cipherWith = (key: Buffer): KnowledgeContentCipher => {
  const encryption = new EncryptionService(
    new ConfigService({ CREDENTIALS_ENCRYPTION_KEY: key.toString('base64') }),
  );
  encryption.onModuleInit();
  return new KnowledgeContentCipher(encryption);
};

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const SERVICE = '33333333-3333-4333-8333-333333333333';
const V1 = JSON.stringify({
  clinic_name: 'Zebra Clinic',
  services: [{ name: 'Cleaning', description: 'SECRET NOTE' }],
});

interface Row {
  id: string;
  tenantId: string;
  status: string;
  error_code: string | null;
  source_text: string | null;
}

/** Just the four statements the job issues. */
function fakeDb(
  rows: Row[],
  options: { raced?: boolean; broken?: string } = {},
) {
  const updates: unknown[][] = [];
  return {
    updates,
    query: jest.fn(async (q: string, p: unknown[] = []) => {
      if (q.includes('FROM ai_training_files f')) {
        return rows.map(({ id, tenantId }) => ({ id, tenantId }));
      }
      if (q.includes('SELECT status, error_code, source_text')) {
        if (options.broken === p[1]) {
          throw Object.assign(new Error('boom SECRET'), { code: '57014' });
        }
        return rows.filter((r) => r.id === p[0]);
      }
      if (q.includes('UPDATE ai_training_files')) {
        updates.push(p);
        return [{ n: options.raced ? 0 : 1 }];
      }
      if (q.includes('FROM services s')) {
        return [{ id: SERVICE, name: 'Cleaning' }];
      }
      return [];
    }),
  };
}

const row = (over: Partial<Row> = {}): Row => ({
  id: 'f1',
  tenantId: TENANT_A,
  status: 'INDEXED',
  error_code: null,
  source_text: V1,
  ...over,
});

describe('knowledge template backfill', () => {
  const cipher = cipherWith(randomBytes(32));

  it('writes nothing on a dry run', async () => {
    const db = fakeDb([row({ source_text: cipher.seal(V1) })]);
    const report = await upgradeKnowledgeTemplates(db, cipher, {
      apply: false,
    });
    expect(report.outcomes).toEqual({ 'would-upgrade': 1 });
    expect(db.updates).toEqual([]);
  });

  it('never prints template text', async () => {
    const db = fakeDb([row(), row({ id: 'f2', tenantId: TENANT_B })], {
      broken: TENANT_B,
    });
    const report = await upgradeKnowledgeTemplates(db, cipher, { apply: true });
    const printed = formatUpgradeReport(report) + JSON.stringify(report);
    expect(printed).not.toMatch(/SECRET|Zebra|Cleaning/);
    expect(printed).toContain('serviceNotes=1 linked/0 unlinked');
    expect(printed).toContain('error=57014');
    // One clinic failing does not stop the other.
    expect(report.outcomes).toEqual({ upgraded: 1, failed: 1 });
  });

  it('writes only over the row it read, and says when it lost the race', async () => {
    const db = fakeDb([row()], { raced: true });
    const report = await upgradeKnowledgeTemplates(db, cipher, { apply: true });
    expect(report.outcomes).toEqual({ changed: 1 });
    const [params] = db.updates;
    expect(params.slice(4)).toEqual(['PENDING', null, V1, 'INDEXED', null]);
  });

  it.each([
    ['sealed with another key', cipherWith(randomBytes(32)).seal(V1)],
    ['not JSON', 'half a {'],
    ['not an object', '["a"]'],
    ['a newer version', '{"v":3,"answers":{}}'],
  ])('leaves a body that is %s untouched', async (_name, source_text) => {
    const db = fakeDb([row({ source_text })]);
    const report = await upgradeKnowledgeTemplates(db, cipher, { apply: true });
    expect(report.outcomes).toEqual({ unreadable: 1 });
    expect(db.updates).toEqual([]);
  });

  it.each([
    ['{"v":2,"answers":{},"legacy":{}}', 'already-current'],
    [null, 'empty'],
  ])('has nothing to do for %s', async (source_text, outcome) => {
    const db = fakeDb([row({ source_text })]);
    const report = await upgradeKnowledgeTemplates(db, cipher, { apply: true });
    expect(report.outcomes).toEqual({ [outcome]: 1 });
    expect(db.updates).toEqual([]);
  });

  describe('arguments', () => {
    it('is a dry run unless told to apply', () => {
      expect(parseUpgradeArgs([])).toEqual({ apply: false });
      expect(parseUpgradeArgs(['--dry-run'])).toEqual({ apply: false });
      expect(parseUpgradeArgs(['--apply', '--tenant', TENANT_A])).toEqual({
        apply: true,
        tenantId: TENANT_A,
      });
      expect(parseUpgradeArgs([`--tenant=${TENANT_A}`]).tenantId).toBe(
        TENANT_A,
      );
    });

    it.each([
      [['--aply']],
      [['--apply=false']],
      [['--apply', '--dry-run']],
      [['--tenant']],
      [['--tenant', 'noor']],
      [['--apply', 'extra']],
    ])('refuses %j instead of guessing', (argv) => {
      expect(() => parseUpgradeArgs(argv)).toThrow();
    });
  });
});
