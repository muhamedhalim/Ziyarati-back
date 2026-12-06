import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { BookingSurface } from '../../entities/Campaigns/BookingAttribution';
import {
  ATTRIBUTION_WINDOW_MS,
  LINK_CODE_RE,
  isLandingPath,
} from './attribution.constants';
import type { AttributionVisitDto } from './dto/attribution.dto';

export interface VisitOutcome {
  /** A relative marketplace path; the marketplace checks it is internal before it redirects. */
  redirectPath: string;
  /** The signed `zb_attr` value to set, when the visit counts. */
  cookie?: string;
}

interface Tags {
  source: string | null;
  medium: string | null;
  campaign: string | null;
  content: string | null;
}

/**
 * Spec 022 (T075, contracts/attribution.md) — campaign visits and the bookings they lead to.
 *
 * A visit (a tracking link or utm tags) is recorded without any personal data: the visitor is an
 * HMAC of the guest cookie under a salt that changes daily, and no IP is kept. The browser gets a
 * signed `zb_attr` cookie naming the visit; when a booking is confirmed within 30 days the visit is
 * tied to the appointment. A later visit replaces the cookie (last non-direct touch).
 *
 * Everything is behind `ATTRIBUTION_ENABLED`; off, a visit changes nothing and a booking records
 * nothing. Recording a booking never fails it.
 */
@Injectable()
export class AttributionService {
  private readonly logger = new Logger(AttributionService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  enabled(): boolean {
    return this.config.get<string>('ATTRIBUTION_ENABLED') === 'true';
  }

  // ---- visit capture ----------------------------------------------------

  async captureVisit(
    dto: AttributionVisitDto,
    guestId: string | undefined,
    now: Date = new Date(),
  ): Promise<VisitOutcome> {
    if ((dto.code === undefined) === (dto.utm === undefined)) {
      throw this.invalid('Send either a link code or utm tags.');
    }
    if (dto.landingPath !== undefined && !isLandingPath(dto.landingPath)) {
      throw this.invalid('landingPath must be a relative marketplace path.');
    }

    if (dto.code !== undefined) {
      // Unknown, inactive or malformed: not an error, just no attribution.
      const fallback = dto.landingPath ?? '/';
      if (!LINK_CODE_RE.test(dto.code)) return { redirectPath: fallback };
      const link = await this.resolveLink(dto.code);
      if (!link) return { redirectPath: fallback };
      // A link still opens its page while attribution is off; it just counts nothing.
      if (!this.enabled()) return { redirectPath: link.path };
      const visitId = await this.insertVisit({
        linkId: link.id,
        tenantId: link.tenantId,
        tags: {
          source: link.utmSource,
          medium: link.utmMedium,
          campaign: link.utmCampaign,
          content: link.utmContent,
        },
        landingPath: link.path,
        guestId,
        now,
      });
      return { redirectPath: link.path, cookie: this.sign(visitId, now) };
    }

    if (!dto.landingPath)
      throw this.invalid('landingPath is required with utm tags.');
    if (!this.enabled()) return { redirectPath: dto.landingPath };
    const utm = dto.utm!;
    const visitId = await this.insertVisit({
      linkId: null,
      tenantId: await this.tenantOfPath(dto.landingPath),
      tags: {
        source: utm.source,
        medium: utm.medium ?? null,
        campaign: utm.campaign ?? null,
        content: utm.content ?? null,
      },
      landingPath: dto.landingPath,
      guestId,
      now,
    });
    return { redirectPath: dto.landingPath, cookie: this.sign(visitId, now) };
  }

  private async resolveLink(code: string): Promise<{
    id: string;
    tenantId: string;
    utmSource: string;
    utmMedium: string;
    utmCampaign: string;
    utmContent: string | null;
    path: string;
  } | null> {
    const rows: Array<{
      id: string;
      tenant_id: string;
      target_type: string;
      utm_source: string;
      utm_medium: string;
      utm_campaign: string;
      utm_content: string | null;
      clinic_slug: string | null;
      doctor_slug: string | null;
      service_slug: string | null;
    }> = await this.dataSource.query(
      `SELECT l.id, l.tenant_id, l.target_type, l.utm_source, l.utm_medium, l.utm_campaign, l.utm_content,
              t.slug AS clinic_slug, sp.public_slug AS doctor_slug, s.public_slug AS service_slug
         FROM tracking_links l
         JOIN tenants t ON t.id = l.tenant_id AND t.deleted_at IS NULL
         LEFT JOIN staff_profiles sp ON sp.id = l.staff_profile_id
         LEFT JOIN services s ON s.id = l.service_id
        WHERE l.code = $1 AND l.is_active = true`,
      [code],
    );
    const r = rows[0];
    if (!r?.clinic_slug) return null;
    const clinic = `/clinics/${encodeURIComponent(r.clinic_slug)}`;
    let path = clinic;
    if (r.target_type === 'DOCTOR' && r.doctor_slug)
      path = `/doctors/${encodeURIComponent(r.doctor_slug)}`;
    else if (r.target_type === 'SERVICE' && r.service_slug)
      path = `${clinic}/services/${encodeURIComponent(r.service_slug)}`;
    return {
      id: r.id,
      tenantId: r.tenant_id,
      utmSource: r.utm_source,
      utmMedium: r.utm_medium,
      utmCampaign: r.utm_campaign,
      utmContent: r.utm_content,
      path,
    };
  }

  /** The clinic a landing path is about (`/clinics/{slug}…` or `/doctors/{slug}`), else none. */
  private async tenantOfPath(path: string): Promise<string | null> {
    const m = /^\/(?:(?:ar|en)\/)?(clinics|doctors)\/([^/]+)/.exec(path);
    if (!m) return null;
    const slug = decodeURIComponent(m[2]);
    const rows: Array<{ id: string }> =
      m[1] === 'clinics'
        ? await this.dataSource.query(
            `SELECT id FROM tenants WHERE slug = $1 AND deleted_at IS NULL`,
            [slug],
          )
        : await this.dataSource.query(
            `SELECT "tenantId" AS id FROM staff_profiles WHERE public_slug = $1`,
            [slug],
          );
    return rows[0]?.id ?? null;
  }

  private async insertVisit(v: {
    linkId: string | null;
    tenantId: string | null;
    tags: Tags;
    landingPath: string;
    guestId: string | undefined;
    now: Date;
  }): Promise<string> {
    const [row]: Array<{ id: string }> = await this.dataSource.query(
      `INSERT INTO attribution_visits
         (link_id, tenant_id, utm_source, utm_medium, utm_campaign, utm_content, landing_path, visitor_hash, visited_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        v.linkId,
        v.tenantId,
        v.tags.source,
        v.tags.medium,
        v.tags.campaign,
        v.tags.content,
        v.landingPath,
        this.visitorHash(v.guestId, v.now),
        v.now,
      ],
    );
    return row.id;
  }

  // ---- booking attribution ---------------------------------------------

  /** Ties a confirmed booking to the visit in the `zb_attr` cookie. Never throws. */
  async recordBooking(
    cookie: string | undefined,
    appointmentId: string,
    surface: BookingSurface,
    now: Date = new Date(),
  ): Promise<void> {
    if (!cookie || !this.enabled()) return;
    try {
      const parsed = this.verify(cookie, now);
      if (!parsed) return;
      const [visit]: Array<{
        id: string;
        link_id: string | null;
        tenant_id: string | null;
        utm_source: string | null;
        utm_medium: string | null;
        utm_campaign: string | null;
        utm_content: string | null;
        landing_path: string;
        visited_at: Date;
      }> = await this.dataSource.query(
        `SELECT id, link_id, tenant_id, utm_source, utm_medium, utm_campaign, utm_content, landing_path, visited_at
           FROM attribution_visits WHERE id = $1`,
        [parsed.visitId],
      );
      if (!visit) return;
      const [appt]: Array<{ tenantId: string }> = await this.dataSource.query(
        `SELECT "tenantId" FROM appointments WHERE id = $1`,
        [appointmentId],
      );
      if (!appt) return;
      // A visit for one clinic never credits a booking at another.
      if (visit.tenant_id && visit.tenant_id !== appt.tenantId) return;
      await this.dataSource.query(
        `INSERT INTO booking_attributions
           (appointment_id, tenant_id, link_id, utm_source, utm_medium, utm_campaign, utm_content,
            landing_path, booking_surface, first_visit_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (appointment_id) DO NOTHING`,
        [
          appointmentId,
          appt.tenantId,
          visit.link_id,
          visit.utm_source,
          visit.utm_medium,
          visit.utm_campaign,
          visit.utm_content,
          visit.landing_path,
          surface,
          visit.visited_at,
        ],
      );
      this.logger.log({
        event: 'attribution.booking.recorded',
        tenantId: appt.tenantId,
        surface,
      });
    } catch (err) {
      // Attribution is a report, never a reason to fail a booking.
      this.logger.warn({
        event: 'attribution.booking.failed',
        message: (err as Error)?.message,
      });
    }
  }

  // ---- cookie and visitor hash -----------------------------------------

  /**
   * Keys are derived from the platform's existing signing secret (no new secret to provision) and
   * namespaced, so a value signed here is never valid anywhere else.
   */
  private key(purpose: string): Buffer {
    const secret =
      this.config.get<string>('ATTRIBUTION_COOKIE_SECRET') ||
      this.config.get<string>('JWT_ACCESS_SECRET') ||
      '';
    if (!secret)
      throw new Error('no signing secret configured for attribution');
    return createHmac('sha256', secret).update(`zb-attr:${purpose}`).digest();
  }

  sign(visitId: string, now: Date): string {
    const body = `v1.${visitId}.${Math.floor(now.getTime() / 1000)}`;
    const mac = createHmac('sha256', this.key('cookie'))
      .update(body)
      .digest('base64url');
    return `${body}.${mac}`;
  }

  verify(value: string, now: Date): { visitId: string; issuedAt: Date } | null {
    const parts = value.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') return null;
    const [, visitId, ts, mac] = parts;
    if (!/^[0-9a-f-]{36}$/i.test(visitId) || !/^\d{1,12}$/.test(ts))
      return null;
    const expected = createHmac('sha256', this.key('cookie'))
      .update(`v1.${visitId}.${ts}`)
      .digest('base64url');
    const a = Buffer.from(mac);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const issuedAt = new Date(Number(ts) * 1000);
    const age = now.getTime() - issuedAt.getTime();
    if (age < -60_000 || age > ATTRIBUTION_WINDOW_MS) return null;
    return { visitId, issuedAt };
  }

  /** HMAC(daily salt, guest id): the same browser is the same visitor for a day, never longer. */
  private visitorHash(guestId: string | undefined, now: Date): string {
    const day = now.toISOString().slice(0, 10);
    const id = guestId || randomBytes(16).toString('hex');
    return createHmac('sha256', this.key(`visitor:${day}`))
      .update(id)
      .digest('hex');
  }

  private invalid(message: string): AppError {
    return new AppError(ErrorCode.UNPROCESSABLE_ENTITY, { message });
  }
}
