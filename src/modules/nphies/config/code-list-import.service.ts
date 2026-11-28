import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { NphiesCode } from '../../../entities/Nphies/NphiesCode';
import { NphiesCodeSystem } from '../../../entities/Nphies/NphiesCodeSystem';
import { ROLE } from '../../../rbac/rbac.constants';
import { NPHIES_REASON, nphiesError } from '../nphies.errors';
import type { PlatformWriter } from './payer-registry.service';

/** One code of a list, in the normalised shape every adapter produces. */
export interface CodeListRecord {
  code: string;
  displayEn?: string | null;
  displayAr?: string | null;
  /** ISO dates (YYYY-MM-DD). */
  validFrom?: string | null;
  validTo?: string | null;
  isActive?: boolean;
}

/**
 * Where a list comes from. The OFFICIAL adapters (ICD-10-AM, SBS, dental and vision codes, specialties,
 * identifier types) are task T052 and wait for the official files (MISS-02, MISS-08, OQ-TRM-01); until then
 * only synthetic sources exist. A source never contains a code typed from memory.
 */
export interface CodeListSource {
  /** The code system URI the list belongs to. */
  readonly uri: string;
  /** The version label of the list as published by its owner. */
  readonly version: string;
  readonly title?: string;
  /** True only for lists made for tests. They are stored and shown as SYNTHETIC, never as official codes. */
  readonly synthetic?: boolean;
  records(): Promise<readonly CodeListRecord[]> | readonly CodeListRecord[];
}

export type CodeListImportStatus = 'IMPORTED' | 'UNCHANGED';

export interface CodeListImportResult {
  status: CodeListImportStatus;
  codeSystemId: string;
  uri: string;
  version: string;
  sourceHash: string;
  codeCount: number;
}

/** The marker every synthetic list carries in its stored title. */
export const SYNTHETIC_TITLE_PREFIX = 'SYNTHETIC TEST LIST';
export const isSyntheticCodeSystem = (
  cs: Pick<NphiesCodeSystem, 'title'>,
): boolean => (cs.title ?? '').startsWith(SYNTHETIC_TITLE_PREFIX);

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const CHUNK = 1000;

/** SHA-256 over a canonical form of the list, so the same content always has the same hash. */
export function hashCodeList(
  uri: string,
  version: string,
  records: readonly CodeListRecord[],
): string {
  const canonical = [...records]
    .map((r) => [
      r.code.trim(),
      r.displayEn ?? null,
      r.displayAr ?? null,
      r.validFrom ?? null,
      r.validTo ?? null,
      r.isActive ?? true,
    ])
    .sort((a, b) => (a[0] as string).localeCompare(b[0] as string));
  return createHash('sha256')
    .update(JSON.stringify({ uri, version, canonical }))
    .digest('hex');
}

/**
 * The versioned NPHIES code-list store (spec 020, T051, data-model A2).
 *
 * - **One row per (uri, version).** The source hash is recorded with it.
 * - **Idempotent.** Importing the same list again (same uri, version AND content) changes nothing.
 * - **Immutable versions.** The same (uri, version) with DIFFERENT content is refused: a correction is a
 *   NEW version. Importing a version never edits, deactivates or deletes an earlier one.
 * - **The active version** of a list is the most recently imported one (`getActiveVersion`).
 * - **Platform-only.** Only a super admin imports; a clinic only reads (and maps) imported codes.
 * - **Synthetic lists are marked.** A synthetic source is stored with a SYNTHETIC title and can be told
 *   apart by {@link isSyntheticCodeSystem}, so a test list is never taken for official codes.
 * - **Atomic.** One transaction per import: a bad record leaves nothing behind.
 */
@Injectable()
export class NphiesCodeListImportService {
  constructor(
    @InjectRepository(NphiesCodeSystem)
    private readonly systems: Repository<NphiesCodeSystem>,
    @InjectRepository(NphiesCode)
    private readonly codes: Repository<NphiesCode>,
    @InjectDataSource() private readonly db: DataSource,
  ) {}

  async import(
    actor: PlatformWriter,
    source: CodeListSource,
  ): Promise<CodeListImportResult> {
    if (!actor || !actor.roles.includes(ROLE.SUPER_ADMIN)) {
      throw nphiesError(
        ErrorCode.FORBIDDEN,
        NPHIES_REASON.REGISTRY_READ_ONLY,
        'Code lists can only be imported by the platform.',
      );
    }
    const records = [...(await source.records())];
    this.validate(source, records);
    const sourceHash = hashCodeList(source.uri, source.version, records);

    return this.db.transaction(async (m) => {
      const systems = m.getRepository(NphiesCodeSystem);
      const existing = await systems.findOne({
        where: { uri: source.uri, version: source.version },
      });
      if (existing) {
        if (existing.sourceHash === sourceHash) {
          return {
            status: 'UNCHANGED',
            codeSystemId: existing.id,
            uri: existing.uri,
            version: existing.version,
            sourceHash,
            codeCount: records.length,
          } satisfies CodeListImportResult;
        }
        throw nphiesError(
          ErrorCode.CONFLICT,
          NPHIES_REASON.CODE_LIST_INVALID,
          'This code list version already exists with different content. Publish a new version instead.',
          {
            detail: 'VERSION_IMMUTABLE',
            uri: source.uri,
            version: source.version,
          },
        );
      }

      const title = source.synthetic
        ? `${SYNTHETIC_TITLE_PREFIX}: ${source.title ?? source.uri}`
        : (source.title ?? null);
      const created = await systems.save(
        systems.create({
          uri: source.uri,
          version: source.version,
          title,
          sourceHash,
        }),
      );
      const codeRepo = m.getRepository(NphiesCode);
      for (let i = 0; i < records.length; i += CHUNK) {
        await codeRepo.insert(
          records.slice(i, i + CHUNK).map((r) => ({
            codeSystemId: created.id,
            code: r.code.trim(),
            displayEn: r.displayEn ?? null,
            displayAr: r.displayAr ?? null,
            isActive: r.isActive ?? true,
            validFrom: r.validFrom ?? null,
            validTo: r.validTo ?? null,
          })),
        );
      }
      return {
        status: 'IMPORTED',
        codeSystemId: created.id,
        uri: created.uri,
        version: created.version,
        sourceHash,
        codeCount: records.length,
      } satisfies CodeListImportResult;
    });
  }

  /** All imported versions of a list, newest first. */
  async listVersions(uri: string): Promise<NphiesCodeSystem[]> {
    return this.systems.find({
      where: { uri },
      order: { importedAt: 'DESC', createdAt: 'DESC' },
    });
  }

  /** The version in force: the most recently imported one, or null if the list was never imported. */
  async getActiveVersion(uri: string): Promise<NphiesCodeSystem | null> {
    return (await this.listVersions(uri))[0] ?? null;
  }

  /**
   * An imported code, from the active version unless a version is named. Returns null for a code that is not
   * in an imported list: a free-text code is never accepted. `onDate` (YYYY-MM-DD) applies the validity dates.
   */
  async findCode(
    uri: string,
    code: string,
    opts: { version?: string; onDate?: string } = {},
  ): Promise<NphiesCode | null> {
    const system = opts.version
      ? await this.systems.findOne({ where: { uri, version: opts.version } })
      : await this.getActiveVersion(uri);
    if (!system) return null;
    const found = await this.codes.findOne({
      where: { codeSystemId: system.id, code: code.trim() },
    });
    if (!found || !found.isActive) return null;
    if (opts.onDate) {
      if (found.validFrom && opts.onDate < found.validFrom) return null;
      if (found.validTo && opts.onDate > found.validTo) return null;
    }
    return found;
  }

  private validate(source: CodeListSource, records: CodeListRecord[]): void {
    const bad = (detail: string) =>
      nphiesError(
        ErrorCode.UNPROCESSABLE_ENTITY,
        NPHIES_REASON.CODE_LIST_INVALID,
        'The code list is invalid.',
        { detail },
      );
    if (!source.uri?.trim()) throw bad('URI_MISSING');
    if (!source.version?.trim()) throw bad('VERSION_MISSING');
    if (records.length === 0) throw bad('EMPTY_LIST');
    const seen = new Set<string>();
    for (const r of records) {
      const code = r.code?.trim();
      if (!code) throw bad('CODE_EMPTY');
      if (seen.has(code)) throw bad('DUPLICATE_CODE');
      seen.add(code);
      for (const d of [r.validFrom, r.validTo])
        if (d && !ISO_DAY.test(d)) throw bad('DATE_INVALID');
      if (r.validFrom && r.validTo && r.validFrom > r.validTo)
        throw bad('PERIOD_INVALID');
    }
  }
}
