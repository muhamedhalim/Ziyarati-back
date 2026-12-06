import { randomInt } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode, isUniqueViolation } from '../../common/errors';
import { BASE62, DEFAULT_MARKETPLACE_URL } from './attribution.constants';
import type {
  CreateTrackingLinkDto,
  ListTrackingLinksQueryDto,
  UpdateTrackingLinkDto,
} from './dto/attribution.dto';

export interface TrackingLinkView {
  id: string;
  code: string;
  /** Where the link lives, ready to copy. */
  url: string;
  targetType: 'CLINIC' | 'DOCTOR' | 'SERVICE';
  doctor: { id: string; name: string | null } | null;
  service: { id: string; name: string } | null;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  utmContent: string | null;
  isActive: boolean;
  createdAt: string;
  visits30: number;
  bookings30: number;
}

const COLUMNS = `
  l.id, l.code, l.target_type, l.staff_profile_id, l.service_id,
  l.utm_source, l.utm_medium, l.utm_campaign, l.utm_content, l.is_active, l.created_at,
  u.full_name AS doctor_name, s.name AS service_name,
  (SELECT count(*)::int FROM attribution_visits v
    WHERE v.link_id = l.id AND v.visited_at > now() - interval '30 days') AS visits30,
  (SELECT count(*)::int FROM booking_attributions b
    WHERE b.link_id = l.id AND b.created_at > now() - interval '30 days') AS bookings30`;

const JOINS = `
  FROM tracking_links l
  LEFT JOIN staff_profiles sp ON sp.id = l.staff_profile_id
  LEFT JOIN users u ON u.id = sp.user_id
  LEFT JOIN services s ON s.id = l.service_id`;

/**
 * Spec 022 (T075) — a clinic's tracking links. Always the caller's clinic: the tenant comes from
 * the session, a doctor or service id is checked to be the clinic's own (404 otherwise), and the
 * source, medium and target never change after creation.
 */
@Injectable()
export class TrackingLinksService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  async list(tenantId: string, query: ListTrackingLinksQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = ['l.tenant_id = $1'];
    const params: unknown[] = [tenantId];
    if (query.targetType) {
      params.push(query.targetType);
      where.push(`l.target_type = $${params.length}`);
    }
    if (query.active) {
      params.push(query.active === 'true');
      where.push(`l.is_active = $${params.length}`);
    }
    const [{ total }]: Array<{ total: number }> = await this.dataSource.query(
      `SELECT count(*)::int AS total FROM tracking_links l WHERE ${where.join(' AND ')}`,
      params,
    );
    const rows: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT ${COLUMNS} ${JOINS}
        WHERE ${where.join(' AND ')}
        ORDER BY l.created_at DESC, l.id
        LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
      params,
    );
    return { data: rows.map((r) => this.view(r)), total, page, limit };
  }

  async create(
    tenantId: string,
    userId: string | null,
    dto: CreateTrackingLinkDto,
  ): Promise<TrackingLinkView> {
    const wantsDoctor = dto.targetType === 'DOCTOR';
    const wantsService = dto.targetType === 'SERVICE';
    if (wantsDoctor !== (dto.doctorId !== undefined)) {
      throw this.invalid('doctorId goes with a DOCTOR link, and only with it.');
    }
    if (wantsService !== (dto.serviceId !== undefined)) {
      throw this.invalid(
        'serviceId goes with a SERVICE link, and only with it.',
      );
    }
    if (dto.doctorId && !(await this.ownsDoctor(tenantId, dto.doctorId))) {
      throw this.notFound();
    }
    if (dto.serviceId && !(await this.ownsService(tenantId, dto.serviceId))) {
      throw this.notFound();
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      const code = this.newCode();
      try {
        const [row]: Array<{ id: string }> = await this.dataSource.query(
          `INSERT INTO tracking_links
             (tenant_id, code, target_type, staff_profile_id, service_id,
              utm_source, utm_medium, utm_campaign, utm_content, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING id`,
          [
            tenantId,
            code,
            dto.targetType,
            dto.doctorId ?? null,
            dto.serviceId ?? null,
            dto.utmSource,
            dto.utmMedium,
            dto.utmCampaign,
            dto.utmContent ?? null,
            userId,
          ],
        );
        return this.one(tenantId, row.id);
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
    }
    throw new AppError(ErrorCode.CONFLICT, {
      message: 'Could not allocate a link code, try again.',
    });
  }

  async update(
    tenantId: string,
    id: string,
    dto: UpdateTrackingLinkDto,
  ): Promise<TrackingLinkView> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw this.notFound();
    const sets: string[] = [];
    const params: unknown[] = [id, tenantId];
    const set = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (dto.isActive !== undefined) set('is_active', dto.isActive);
    if (dto.utmCampaign !== undefined) set('utm_campaign', dto.utmCampaign);
    if (dto.utmContent !== undefined) set('utm_content', dto.utmContent);
    if (sets.length > 0) {
      const res: unknown[] = await this.dataSource.query(
        `UPDATE tracking_links SET ${sets.join(', ')}, updated_at = now()
          WHERE id = $1 AND tenant_id = $2 RETURNING id`,
        params,
      );
      if (res.length === 0 || (Array.isArray(res[0]) && res[0].length === 0)) {
        throw this.notFound();
      }
    }
    return this.one(tenantId, id);
  }

  private async one(tenantId: string, id: string): Promise<TrackingLinkView> {
    const rows: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT ${COLUMNS} ${JOINS} WHERE l.id = $1 AND l.tenant_id = $2`,
      [id, tenantId],
    );
    if (!rows[0]) throw this.notFound();
    return this.view(rows[0]);
  }

  private async ownsDoctor(tenantId: string, id: string): Promise<boolean> {
    const rows: unknown[] = await this.dataSource.query(
      `SELECT 1 FROM staff_profiles WHERE id = $1 AND "tenantId" = $2`,
      [id, tenantId],
    );
    return rows.length > 0;
  }

  private async ownsService(tenantId: string, id: string): Promise<boolean> {
    const rows: unknown[] = await this.dataSource.query(
      `SELECT 1 FROM services WHERE id = $1 AND "tenantId" = $2 AND deleted_at IS NULL`,
      [id, tenantId],
    );
    return rows.length > 0;
  }

  private newCode(): string {
    let out = '';
    for (let i = 0; i < 10; i++) out += BASE62[randomInt(BASE62.length)];
    return out;
  }

  private view(r: Record<string, unknown>): TrackingLinkView {
    const base = (
      this.config.get<string>('MARKETPLACE_PUBLIC_URL') ||
      DEFAULT_MARKETPLACE_URL
    ).replace(/\/+$/, '');
    return {
      id: r.id as string,
      code: r.code as string,
      url: `${base}/r/${r.code as string}`,
      targetType: r.target_type as TrackingLinkView['targetType'],
      doctor: r.staff_profile_id
        ? {
            id: r.staff_profile_id as string,
            name: (r.doctor_name as string | null) ?? null,
          }
        : null,
      service: r.service_id
        ? { id: r.service_id as string, name: r.service_name as string }
        : null,
      utmSource: r.utm_source as string,
      utmMedium: r.utm_medium as string,
      utmCampaign: r.utm_campaign as string,
      utmContent: (r.utm_content as string | null) ?? null,
      isActive: r.is_active as boolean,
      createdAt: new Date(r.created_at as string).toISOString(),
      visits30: Number(r.visits30),
      bookings30: Number(r.bookings30),
    };
  }

  private notFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, { message: 'Not found' });
  }

  private invalid(message: string): AppError {
    return new AppError(ErrorCode.UNPROCESSABLE_ENTITY, { message });
  }
}
