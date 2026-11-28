import { Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { NphiesPayer } from '../../../entities/Nphies/NphiesPayer';
import { ROLE } from '../../../rbac/rbac.constants';
import { NPHIES_REASON, nphiesError } from '../nphies.errors';
import type { NphiesEnvironment } from './provider-profile.service';

export type PayerKind = 'HIC' | 'TPA';

/**
 * One payer of the NORMALISED record set the registry is fed from. The official "Essential Lists" file
 * format is PENDING OQ-PAY-01, so an adapter (task T049) turns that file into this shape; nothing here
 * parses a file or invents a payer.
 */
export interface PayerRecord {
  licenceSystem: string;
  licenceValue: string;
  nameEn: string;
  nameAr?: string | null;
  kind: PayerKind;
  /** A TPA acts on behalf of an HIC (V2.7 section 4.1). The HIC is named by its licence. */
  parentLicenceSystem?: string | null;
  parentLicenceValue?: string | null;
}

export interface PayerLoadResult {
  created: number;
  updated: number;
  unchanged: number;
}

/** The only principal that may write the registry: a platform super admin (the registry has no tenant). */
export interface PlatformWriter {
  id: string;
  roles: readonly string[];
}

const keyOf = (system: string, value: string) => `${system}\u0000${value}`;

/**
 * The platform payer and TPA registry (spec 020, T048, data-model A1).
 *
 * - **Platform-only writes.** Every write takes the acting principal and refuses anything but `super_admin`.
 *   The registry has no tenant column, so a clinic reads it (through its own routes) and never writes it.
 * - **Versioned.** Each row records the version of the source list it came from.
 * - **Idempotent.** Loading the same record set twice is a no-op; a changed record is updated in place, and
 *   nothing is ever deleted (a payer that disappears from a list is not removed behind a clinic's contract).
 * - **Atomic.** A load is one transaction: a bad record leaves the registry exactly as it was.
 * - A TPA linked to an unknown HIC, or to something that is not an HIC, is refused.
 */
@Injectable()
export class NphiesPayerRegistryService {
  constructor(
    @InjectRepository(NphiesPayer)
    private readonly payers: Repository<NphiesPayer>,
    @InjectDataSource() private readonly db: DataSource,
  ) {}

  async list(
    environment: NphiesEnvironment,
    opts: { activeOnly?: boolean } = {},
  ): Promise<NphiesPayer[]> {
    return this.payers.find({
      where: {
        environment,
        ...(opts.activeOnly ? { isActive: true } : {}),
      },
      order: { nameEn: 'ASC' },
    });
  }

  async findByLicence(
    environment: NphiesEnvironment,
    licenceSystem: string,
    licenceValue: string,
  ): Promise<NphiesPayer | null> {
    return this.payers.findOne({
      where: { environment, licenceSystem, licenceValue },
    });
  }

  /** Loads a normalised record set. Platform super admin only. */
  async loadRecords(
    actor: PlatformWriter,
    environment: NphiesEnvironment,
    records: readonly PayerRecord[],
    sourceListVersion: string,
  ): Promise<PayerLoadResult> {
    this.assertPlatformWriter(actor);
    this.validate(records, sourceListVersion);

    return this.db.transaction(async (m) => {
      const repo = m.getRepository(NphiesPayer);
      const existing = await repo.find({ where: { environment } });
      const byKey = new Map(
        existing.map((p) => [keyOf(p.licenceSystem, p.licenceValue), p]),
      );
      const result: PayerLoadResult = { created: 0, updated: 0, unchanged: 0 };

      // HICs first, so a TPA in the same set can link to an HIC of the same set.
      const ordered = [
        ...records.filter((r) => r.kind === 'HIC'),
        ...records.filter((r) => r.kind === 'TPA'),
      ];
      for (const r of ordered) {
        const parentId = await this.resolveParent(r, byKey);
        const key = keyOf(r.licenceSystem, r.licenceValue);
        const current = byKey.get(key);
        const wanted = {
          nameEn: r.nameEn.trim(),
          nameAr: r.nameAr?.trim() || null,
          kind: r.kind,
          parentPayerId: parentId,
          isActive: true,
          sourceListVersion,
        };
        if (!current) {
          const created = await repo.save(
            repo.create({
              environment,
              licenceSystem: r.licenceSystem,
              licenceValue: r.licenceValue,
              ...wanted,
            }),
          );
          byKey.set(key, created);
          result.created++;
          continue;
        }
        const same =
          current.nameEn === wanted.nameEn &&
          current.nameAr === wanted.nameAr &&
          current.kind === wanted.kind &&
          current.parentPayerId === wanted.parentPayerId &&
          current.isActive === wanted.isActive &&
          current.sourceListVersion === wanted.sourceListVersion;
        if (same) {
          result.unchanged++;
          continue;
        }
        Object.assign(current, wanted);
        await repo.save(current);
        result.updated++;
      }
      return result;
    });
  }

  private assertPlatformWriter(actor: PlatformWriter | undefined): void {
    if (!actor || !actor.roles.includes(ROLE.SUPER_ADMIN)) {
      throw nphiesError(
        ErrorCode.FORBIDDEN,
        NPHIES_REASON.REGISTRY_READ_ONLY,
        'The payer registry can only be changed by the platform.',
      );
    }
  }

  private validate(records: readonly PayerRecord[], version: string): void {
    const bad = (detail: string) =>
      nphiesError(
        ErrorCode.UNPROCESSABLE_ENTITY,
        NPHIES_REASON.PAYER_LINK_UNKNOWN,
        'The payer record set is invalid.',
        { detail },
      );
    if (!version || !version.trim()) throw bad('SOURCE_VERSION_MISSING');
    const seen = new Set<string>();
    for (const r of records) {
      if (
        !r.licenceSystem?.trim() ||
        !r.licenceValue?.trim() ||
        !r.nameEn?.trim()
      )
        throw bad('RECORD_INCOMPLETE');
      if (r.kind !== 'HIC' && r.kind !== 'TPA') throw bad('KIND_INVALID');
      const k = keyOf(r.licenceSystem, r.licenceValue);
      if (seen.has(k)) throw bad('DUPLICATE_RECORD');
      seen.add(k);
      if (r.kind === 'HIC' && (r.parentLicenceSystem || r.parentLicenceValue))
        throw bad('HIC_CANNOT_HAVE_PARENT');
      if (!!r.parentLicenceSystem !== !!r.parentLicenceValue)
        throw bad('PARENT_INCOMPLETE');
    }
  }

  /** The id of the HIC a TPA acts for. Refuses an unknown HIC, or a parent that is itself not an HIC. */
  private async resolveParent(
    r: PayerRecord,
    byKey: Map<string, NphiesPayer>,
  ): Promise<string | null> {
    if (r.kind !== 'TPA' || !r.parentLicenceSystem || !r.parentLicenceValue)
      return null;
    const parent = byKey.get(
      keyOf(r.parentLicenceSystem, r.parentLicenceValue),
    );
    if (!parent || parent.kind !== 'HIC') {
      throw nphiesError(
        ErrorCode.UNPROCESSABLE_ENTITY,
        NPHIES_REASON.PAYER_LINK_UNKNOWN,
        'A TPA is linked to an HIC that is not in the registry.',
        { detail: 'PARENT_UNKNOWN', tpa: r.licenceValue },
      );
    }
    return parent.id;
  }
}
