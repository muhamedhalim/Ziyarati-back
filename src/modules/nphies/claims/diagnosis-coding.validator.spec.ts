import type { ConfigService } from '@nestjs/config';

import type { NphiesCode } from '../../../entities/Nphies/NphiesCode';
import type { NphiesCodeSystem } from '../../../entities/Nphies/NphiesCodeSystem';
import {
  SYNTHETIC_TITLE_PREFIX,
  type NphiesCodeListImportService,
} from '../config/code-list-import.service';
import { DiagnosisCodingValidator } from './diagnosis-coding.validator';

/**
 * NPHIES spec 020, T055 — the diagnosis coding guard, tested with a SYNTHETIC list only (SYN-nnn placeholders,
 * never ICD-10-AM codes). The code-list store is replaced by a small in-memory stand-in with the same two
 * methods the guard uses; the store itself is covered by the T051 spec against Postgres.
 */
const URI = 'https://example.invalid/synthetic-diagnoses';

interface Row {
  id: string;
  code: string;
  isActive: boolean;
  validFrom: string | null;
  validTo: string | null;
}

function fakeLists(
  opts: { synthetic?: boolean; rows?: Row[]; imported?: boolean } = {},
) {
  const system = {
    id: 'cs-1',
    uri: URI,
    version: '1',
    title:
      opts.synthetic === false
        ? 'Official-looking title'
        : `${SYNTHETIC_TITLE_PREFIX}: diagnoses`,
  } as NphiesCodeSystem;
  const rows: Row[] = opts.rows ?? [
    {
      id: 'c1',
      code: 'SYN-001',
      isActive: true,
      validFrom: null,
      validTo: null,
    },
    {
      id: 'c2',
      code: 'SYN-002',
      isActive: true,
      validFrom: '2026-01-01',
      validTo: '2026-06-30',
    },
    {
      id: 'c3',
      code: 'SYN-OLD',
      isActive: false,
      validFrom: null,
      validTo: null,
    },
  ];
  return {
    getActiveVersion: jest.fn(async (uri: string) =>
      opts.imported === false || uri !== URI ? null : system,
    ),
    findCode: jest.fn(
      async (
        uri: string,
        code: string,
        o: { version?: string; onDate?: string } = {},
      ) => {
        if (uri !== URI || (o.version && o.version !== '1')) return null;
        const r = rows.find((x) => x.code === code.trim());
        if (!r || !r.isActive) return null;
        if (
          o.onDate &&
          ((r.validFrom && o.onDate < r.validFrom) ||
            (r.validTo && o.onDate > r.validTo))
        )
          return null;
        return {
          id: r.id,
          code: r.code,
          codeSystemId: system.id,
        } as NphiesCode;
      },
    ),
  } as unknown as NphiesCodeListImportService & {
    getActiveVersion: jest.Mock;
    findCode: jest.Mock;
  };
}

const guard = (lists: ReturnType<typeof fakeLists>, env = 'simulated') =>
  new DiagnosisCodingValidator(lists, {
    get: () => env,
  } as unknown as ConfigService);

describe('DiagnosisCodingValidator (spec 020, T055)', () => {
  it('accepts a code from the active imported list and returns the IMPORTED code, not the typed text', async () => {
    const coded = await guard(fakeLists()).resolve(
      { label: 'Synthetic', code: ' SYN-001 ' },
      { codeSystemUri: URI },
    );
    expect(coded).toEqual({
      codeId: 'c1',
      code: 'SYN-001',
      codeSystemUri: URI,
      codeSystemVersion: '1',
    });
  });

  it.each([
    [
      'a free-text code that looks official',
      { label: 'Cholera', code: 'A00.0' },
      'DIAGNOSIS_CODE_NOT_LISTED',
    ],
    ['a label with no code', { label: 'Headache' }, 'DIAGNOSIS_CODE_MISSING'],
    [
      'an empty code',
      { label: 'Headache', code: '   ' },
      'DIAGNOSIS_CODE_MISSING',
    ],
    [
      'a code that is not in the list',
      { code: 'SYN-999' },
      'DIAGNOSIS_CODE_NOT_LISTED',
    ],
    ['an inactive code', { code: 'SYN-OLD' }, 'DIAGNOSIS_CODE_NOT_LISTED'],
    [
      'a lower-case variant (matching is exact)',
      { code: 'syn-001' },
      'DIAGNOSIS_CODE_NOT_LISTED',
    ],
  ])(
    'refuses %s before anything is persisted',
    async (_n, diagnosis, detail) => {
      await expect(
        guard(fakeLists()).resolve(diagnosis, { codeSystemUri: URI }),
      ).rejects.toMatchObject({
        code: 'UNPROCESSABLE_ENTITY',
        publicContext: { reason: 'NPHIES_CODE_NOT_IMPORTED', detail },
      });
    },
  );

  it('applies the date of service to the code validity', async () => {
    const g = guard(fakeLists());
    await expect(
      g.resolve(
        { code: 'SYN-002' },
        { codeSystemUri: URI, onDate: '2026-03-15' },
      ),
    ).resolves.toMatchObject({
      code: 'SYN-002',
    });
    for (const day of ['2025-12-31', '2026-07-01']) {
      await expect(
        g.resolve({ code: 'SYN-002' }, { codeSystemUri: URI, onDate: day }),
      ).rejects.toMatchObject({
        publicContext: { detail: 'DIAGNOSIS_CODE_NOT_LISTED' },
      });
    }
  });

  it('refuses everything while no list has been imported, and never invents a code system URI', async () => {
    const none = fakeLists({ imported: false });
    await expect(
      guard(none).resolve({ code: 'SYN-001' }, { codeSystemUri: URI }),
    ).rejects.toMatchObject({
      publicContext: { detail: 'NO_ACTIVE_LIST' },
    });
    const g = guard(fakeLists());
    await expect(
      g.resolve({ code: 'SYN-001' }, { codeSystemUri: '' }),
    ).rejects.toMatchObject({
      publicContext: { detail: 'NO_ACTIVE_LIST' },
    });
    await expect(
      g.resolve(
        { code: 'SYN-001' },
        { codeSystemUri: 'https://unknown.invalid/list' },
      ),
    ).rejects.toMatchObject({
      publicContext: { detail: 'NO_ACTIVE_LIST' },
    });
  });

  it('accepts a synthetic list only in the simulator (and disabled), never in OBA or production', async () => {
    for (const env of ['oba', 'production']) {
      await expect(
        guard(fakeLists(), env).resolve(
          { code: 'SYN-001' },
          { codeSystemUri: URI },
        ),
      ).rejects.toMatchObject({
        publicContext: { detail: 'SYNTHETIC_LIST_NOT_ALLOWED' },
      });
    }
    for (const env of ['simulated', 'disabled']) {
      await expect(
        guard(fakeLists(), env).resolve(
          { code: 'SYN-001' },
          { codeSystemUri: URI },
        ),
      ).resolves.toBeDefined();
    }
    // a list that is not marked synthetic is not blocked by that rule
    await expect(
      guard(fakeLists({ synthetic: false }), 'production').resolve(
        { code: 'SYN-001' },
        { codeSystemUri: URI },
      ),
    ).resolves.toBeDefined();
  });

  it('resolveAll numbers the diagnoses from 1 and refuses the whole claim on the first bad one', async () => {
    const g = guard(fakeLists());
    await expect(
      g.resolveAll([{ code: 'SYN-001' }, { code: 'SYN-002' }], {
        codeSystemUri: URI,
        onDate: '2026-03-15',
      }),
    ).resolves.toEqual([
      expect.objectContaining({ sequence: 1, code: 'SYN-001' }),
      expect.objectContaining({ sequence: 2, code: 'SYN-002' }),
    ]);
    await expect(
      g.resolveAll(
        [{ code: 'SYN-001' }, { code: 'free text' }, { code: 'SYN-002' }],
        { codeSystemUri: URI },
      ),
    ).rejects.toMatchObject({
      publicContext: { detail: 'DIAGNOSIS_CODE_NOT_LISTED' },
    });
    await expect(
      g.resolveAll([], { codeSystemUri: URI }),
    ).rejects.toMatchObject({
      publicContext: { detail: 'NO_DIAGNOSIS' },
    });
  });

  it('never uses the clinical label as a code', async () => {
    const lists = fakeLists();
    await expect(
      guard(lists).resolve(
        { label: 'SYN-001', code: undefined },
        { codeSystemUri: URI },
      ),
    ).rejects.toMatchObject({
      publicContext: { detail: 'DIAGNOSIS_CODE_MISSING' },
    });
    expect(lists.findCode).not.toHaveBeenCalled();
  });
});
