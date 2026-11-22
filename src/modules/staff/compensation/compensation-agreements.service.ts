import { createHash } from 'crypto';

import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { fromCents, toCents } from '../../../common/utils/money.util';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { todayInZone } from '../../analytics/analytics.constants';
import { queryReportingTimezone } from '../../analytics/reporting-timezone.sql';
import { scheduleFinanceCacheBust } from '../../finance-periods/finance-cache-bust';
import { assertSupportedCurrency } from '../../finance-periods/finance-currency';
import { recordTransition } from '../../finance-periods/finance-transitions';
import { termValueUnits } from './compensation-calc';
import type {
  CreateAgreementDto,
  QueryAgreementsDto,
} from './dto/compensation.dto';

const MIN_REASON = 3;

export type AgreementSource = 'MANUAL' | 'MIGRATED' | 'LEGACY_API';

export interface AgreementTermView {
  scope: 'DEFAULT' | 'SERVICE';
  serviceId: string | null;
  serviceName: string | null;
  kind: 'PERCENT' | 'FIXED_PER_LINE';
  value: number;
}

export interface AgreementView {
  id: string;
  staffId: string;
  staffName: string | null;
  effectiveFrom: string;
  currency: string;
  periodicAmount: number | null;
  monthlyMinimum: number | null;
  reason: string | null;
  source: AgreementSource;
  createdByUserId: string | null;
  createdAt: string;
  /** The version in force today (the latest one that has started). */
  current: boolean;
  terms: AgreementTermView[];
}

type AgreementRow = {
  id: string;
  staffId: string;
  staff_name: string | null;
  effective_from: string | Date;
  currency: string;
  periodic_amount: string | null;
  monthly_minimum: string | null;
  reason: string | null;
  source: AgreementSource;
  created_by_user_id: string | null;
  created_at: Date;
  terms: Array<{
    scope: 'DEFAULT' | 'SERVICE';
    serviceId: string | null;
    serviceName: string | null;
    kind: 'PERCENT' | 'FIXED_PER_LINE';
    value: string | number;
  }>;
};

const ymd = (v: string | Date): string =>
  typeof v === 'string'
    ? v.slice(0, 10)
    : `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;

const view = (r: AgreementRow, currentId: string | null): AgreementView => ({
  id: r.id,
  staffId: r.staffId,
  staffName: r.staff_name,
  effectiveFrom: ymd(r.effective_from),
  currency: r.currency.trim(),
  periodicAmount: r.periodic_amount === null ? null : Number(r.periodic_amount),
  monthlyMinimum: r.monthly_minimum === null ? null : Number(r.monthly_minimum),
  reason: r.reason,
  source: r.source,
  createdByUserId: r.created_by_user_id,
  createdAt: r.created_at.toISOString(),
  current: r.id === currentId,
  terms: r.terms.map((t) => ({
    scope: t.scope,
    serviceId: t.serviceId,
    serviceName: t.serviceName,
    kind: t.kind,
    value: Number(t.value),
  })),
});

const SELECT_AGREEMENTS = `
  SELECT ca."id", ca."staffId", u."full_name" AS staff_name, ca."effective_from", ca."currency",
         ca."periodic_amount", ca."monthly_minimum", ca."reason", ca."source",
         ca."created_by_user_id", ca."created_at",
         (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'scope', t."scope", 'serviceId', t."serviceId", 'serviceName', s."name",
                   'kind', t."kind", 'value', t."value")
                 ORDER BY t."scope" DESC, s."name"), '[]'::jsonb)
            FROM "compensation_agreement_terms" t
            LEFT JOIN "services" s ON s."id" = t."serviceId"
           WHERE t."agreementId" = ca."id") AS terms
    FROM "compensation_agreements" ca
    JOIN "staff_profiles" sp ON sp."id" = ca."staffId"
    LEFT JOIN "users" u ON u."id" = sp."user_id"`;

/** What a normalised request looks like, so a replay can be compared with what was stored. */
interface NormalisedTerm {
  scope: 'DEFAULT' | 'SERVICE';
  serviceId: string | null;
  kind: 'PERCENT' | 'FIXED_PER_LINE';
  units: number;
}

/**
 * Compensation agreement versions (spec 018, T093, FR-020/021). A change creates
 * a NEW version effective from a date; versions are append-only, so the entries
 * already earned never move. The write takes an advisory lock per (tenant,
 * doctor) so two concurrent versions for one doctor serialise.
 */
@Injectable()
export class CompensationAgreementsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  async list(tenantId: string, dto: QueryAgreementsDto) {
    const tz = await queryReportingTimezone(this.dataSource, tenantId);
    const today = todayInZone(tz);
    const rows = (await this.dataSource.query(
      `${SELECT_AGREEMENTS}
        WHERE ca."tenantId" = $1 AND ($2::uuid IS NULL OR ca."staffId" = $2::uuid)
        ORDER BY ca."staffId", ca."effective_from" DESC`,
      [tenantId, dto.staffId ?? null],
    )) as AgreementRow[];
    // The version in force today, per doctor: the latest one that has started.
    const currentByStaff = new Map<string, string>();
    for (const r of rows) {
      if (ymd(r.effective_from) <= today && !currentByStaff.has(r.staffId)) {
        currentByStaff.set(r.staffId, r.id);
      }
    }
    return {
      today,
      data: rows.map((r) => view(r, currentByStaff.get(r.staffId) ?? null)),
    };
  }

  /** A single version, already read through the caller's transaction. */
  async byId(
    m: EntityManager | DataSource,
    tenantId: string,
    id: string,
  ): Promise<AgreementView> {
    const [row] = (await m.query(
      `${SELECT_AGREEMENTS} WHERE ca."id" = $1 AND ca."tenantId" = $2`,
      [id, tenantId],
    )) as AgreementRow[];
    if (!row) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Agreement not found',
      });
    }
    return view(row, null);
  }

  async create(
    tenantId: string,
    dto: CreateAgreementDto,
    ctx: { key: string; actorId: string | null; source?: AgreementSource },
  ) {
    const reason = dto.reason.trim();
    if (reason.length < MIN_REASON)
      throw new AppError(ErrorCode.REASON_REQUIRED);
    const terms = this.normaliseTerms(dto);
    const periodicCents =
      dto.periodicAmount === undefined ? null : toCents(dto.periodicAmount);
    const minimumCents =
      dto.monthlyMinimum === undefined ? null : toCents(dto.monthlyMinimum);
    const keyHash = createHash('sha256')
      .update(`agreement:${tenantId}:${ctx.key}`)
      .digest('hex')
      .slice(0, 32);

    const result = await this.dataSource.transaction(async (m) => {
      return this.createWithin(m, tenantId, {
        staffId: dto.staffId,
        effectiveFrom: dto.effectiveFrom,
        currency: dto.currency,
        terms,
        periodicCents,
        minimumCents,
        reason,
        source: ctx.source ?? 'MANUAL',
        actorId: ctx.actorId,
        keyHash,
      });
    });

    if (!result.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.actorId,
        branchId: null,
        action: 'finance.compensation.agreement.created',
        entityType: 'compensation_agreement',
        entityId: result.id,
        entityLabel: result.staffName ?? 'Doctor',
        after: {
          effectiveFrom: dto.effectiveFrom,
          currency: result.currency,
          terms: terms.length,
          hasPeriodic: periodicCents !== null && periodicCents > 0,
          hasMinimum: minimumCents !== null && minimumCents > 0,
          source: ctx.source ?? 'MANUAL',
        },
      });
    }
    const created = await this.byId(this.dataSource, tenantId, result.id);
    return { ...created, replay: result.replay };
  }

  /**
   * The version insert, inside the CALLER's transaction (the legacy commission
   * adapter creates its version in the same transaction as its legacy rule).
   */
  async createWithin(
    m: EntityManager,
    tenantId: string,
    input: {
      staffId: string;
      effectiveFrom: string;
      currency?: string;
      terms: NormalisedTerm[];
      periodicCents: number | null;
      minimumCents: number | null;
      reason: string;
      source: AgreementSource;
      actorId: string | null;
      keyHash: string;
      /** The migration script sets the go-live date itself: no "not before today" rule. */
      allowPast?: boolean;
    },
  ): Promise<{
    id: string;
    replay: boolean;
    currency: string;
    staffName: string | null;
  }> {
    const [staff] = (await m.query(
      `SELECT sp."id", u."full_name" AS name FROM "staff_profiles" sp
         LEFT JOIN "users" u ON u."id" = sp."user_id"
        WHERE sp."id" = $1 AND sp."tenantId" = $2`,
      [input.staffId, tenantId],
    )) as Array<{ id: string; name: string | null }>;
    if (!staff) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Staff member not found',
      });
    }

    if (!input.allowPast) {
      // OD-8: a version starts today or later (clinic-local). A retroactive
      // correction is a manual adjustment with a reason.
      const today = todayInZone(await queryReportingTimezone(m, tenantId));
      if (input.effectiveFrom < today) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message:
            'An agreement version cannot start in the past: record a manual adjustment for a retroactive correction',
          publicContext: { field: 'effectiveFrom', today },
        });
      }
    }

    const currency = assertSupportedCurrency(
      input.currency ?? (await this.clinicCurrency(m, tenantId)),
    );

    // Serialise versions of one doctor.
    await m.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [
      `comp:agreement:${tenantId}`,
      input.staffId,
    ]);

    await this.assertServices(m, tenantId, input.terms);

    const [existing] = (await m.query(
      `SELECT ca."id", ca."currency", ca."periodic_amount", ca."monthly_minimum",
              (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                        'scope', t."scope", 'serviceId', t."serviceId", 'kind', t."kind", 'value', t."value")
                      ), '[]'::jsonb)
                 FROM "compensation_agreement_terms" t WHERE t."agreementId" = ca."id") AS terms
         FROM "compensation_agreements" ca
        WHERE ca."tenantId" = $1 AND ca."staffId" = $2 AND ca."effective_from" = $3::date`,
      [tenantId, input.staffId, input.effectiveFrom],
    )) as Array<{
      id: string;
      currency: string;
      periodic_amount: string | null;
      monthly_minimum: string | null;
      terms: Array<{
        scope: 'DEFAULT' | 'SERVICE';
        serviceId: string | null;
        kind: 'PERCENT' | 'FIXED_PER_LINE';
        value: string | number;
      }>;
    }>;
    if (existing) {
      // The same request again (a retry) → the stored version; anything else
      // for that date is a conflict, never an overwrite (versions are immutable).
      const same =
        existing.currency.trim() === currency &&
        (existing.periodic_amount === null
          ? input.periodicCents === null
          : toCents(existing.periodic_amount) === input.periodicCents) &&
        (existing.monthly_minimum === null
          ? input.minimumCents === null
          : toCents(existing.monthly_minimum) === input.minimumCents) &&
        this.sameTerms(existing.terms, input.terms);
      if (same) {
        return {
          id: existing.id,
          replay: true,
          currency,
          staffName: staff.name,
        };
      }
      throw new AppError(ErrorCode.INVALID_STATE, {
        message:
          'A different agreement version already starts on that date: choose another date',
        publicContext: {
          reason: 'AGREEMENT_VERSION_EXISTS',
          effectiveFrom: input.effectiveFrom,
        },
      });
    }

    const [created] = (await m.query(
      `INSERT INTO "compensation_agreements"
         ("tenantId", "staffId", "effective_from", "periodic_amount", "monthly_minimum",
          "currency", "reason", "source", "created_by_user_id")
       VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9)
       RETURNING "id"`,
      [
        tenantId,
        input.staffId,
        input.effectiveFrom,
        input.periodicCents === null ? null : fromCents(input.periodicCents),
        input.minimumCents === null ? null : fromCents(input.minimumCents),
        currency,
        input.reason,
        input.source,
        input.actorId,
      ],
    )) as Array<{ id: string }>;

    if (input.terms.length > 0) {
      const params: unknown[] = [tenantId, created.id];
      const values = input.terms.map((t) => {
        params.push(t.scope, t.serviceId, t.kind, fromCents(t.units));
        const n = params.length;
        return `($1, $2, $${n - 3}, $${n - 2}, $${n - 1}, $${n})`;
      });
      await m.query(
        `INSERT INTO "compensation_agreement_terms"
           ("tenantId", "agreementId", "scope", "serviceId", "kind", "value")
         VALUES ${values.join(', ')}`,
        params,
      );
    }

    await recordTransition(m, tenantId, {
      entityType: 'compensation_agreement',
      entityId: created.id,
      fromStatus: null,
      toStatus: 'CREATED',
      actorId: input.actorId,
      reason: input.reason,
      metadata: {
        keyHash: input.keyHash,
        staffId: input.staffId,
        effectiveFrom: input.effectiveFrom,
        source: input.source,
        terms: input.terms.length,
        periodicAmount:
          input.periodicCents === null ? null : fromCents(input.periodicCents),
        monthlyMinimum:
          input.minimumCents === null ? null : fromCents(input.minimumCents),
      },
    });
    scheduleFinanceCacheBust(m, tenantId);
    return { id: created.id, replay: false, currency, staffName: staff.name };
  }

  /** Validates the terms of a request and converts them to stored units. */
  normaliseTerms(dto: Pick<CreateAgreementDto, 'terms'>): NormalisedTerm[] {
    const seen = new Set<string>();
    return dto.terms.map((t, i) => {
      if (t.scope === 'DEFAULT' && t.serviceId) {
        throw this.invalid(`terms[${i}]`, 'a DEFAULT term takes no service');
      }
      if (t.scope === 'SERVICE' && !t.serviceId) {
        throw this.invalid(`terms[${i}]`, 'a SERVICE term needs a serviceId');
      }
      const key = `${t.scope}:${t.serviceId ?? ''}`;
      if (seen.has(key)) {
        throw this.invalid(
          `terms[${i}]`,
          t.scope === 'DEFAULT'
            ? 'only one DEFAULT term is allowed'
            : 'only one term per service is allowed',
        );
      }
      seen.add(key);
      let units: number;
      try {
        units = termValueUnits(t.kind, t.value);
      } catch {
        throw this.invalid(
          `terms[${i}].value`,
          t.kind === 'PERCENT'
            ? 'a percentage must be between 0 and 100'
            : 'invalid amount',
        );
      }
      return {
        scope: t.scope,
        serviceId: t.serviceId ?? null,
        kind: t.kind,
        units,
      };
    });
  }

  private invalid(field: string, message: string): AppError {
    return new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message,
      publicContext: { field },
    });
  }

  private sameTerms(
    stored: Array<{
      scope: 'DEFAULT' | 'SERVICE';
      serviceId: string | null;
      kind: 'PERCENT' | 'FIXED_PER_LINE';
      value: string | number;
    }>,
    wanted: NormalisedTerm[],
  ): boolean {
    if (stored.length !== wanted.length) return false;
    const norm = (
      scope: string,
      serviceId: string | null,
      kind: string,
      units: number,
    ) => `${scope}|${serviceId ?? ''}|${kind}|${units}`;
    const a = stored
      .map((t) => norm(t.scope, t.serviceId, t.kind, toCents(t.value)))
      .sort();
    const b = wanted
      .map((t) => norm(t.scope, t.serviceId, t.kind, t.units))
      .sort();
    return a.every((x, i) => x === b[i]);
  }

  private async assertServices(
    m: EntityManager,
    tenantId: string,
    terms: NormalisedTerm[],
  ): Promise<void> {
    const ids = terms
      .filter((t) => t.serviceId)
      .map((t) => t.serviceId as string);
    if (ids.length === 0) return;
    const rows = (await m.query(
      `SELECT "id" FROM "services" WHERE "tenantId" = $1 AND "id" = ANY($2::uuid[])`,
      [tenantId, ids],
    )) as Array<{ id: string }>;
    if (rows.length !== new Set(ids).size) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Service not found' });
    }
  }

  private async clinicCurrency(
    m: EntityManager,
    tenantId: string,
  ): Promise<string> {
    const rows = (await m.query(
      `SELECT "currency" FROM "tenant_settings" WHERE "tenant_id" = $1`,
      [tenantId],
    )) as Array<{ currency: string | null }>;
    return (rows[0]?.currency ?? 'SAR').trim().toUpperCase();
  }
}
