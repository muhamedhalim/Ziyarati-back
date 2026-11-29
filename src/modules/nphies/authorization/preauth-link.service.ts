import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { returnedRows } from '../messaging/nphies-ledger.service';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';

export interface PreauthLinkInput {
  /** The line of the authorization (its sequence). */
  authorizationItemSequence: number;
  /** A service of an appointment of the same clinic. */
  appointmentServiceId: string;
}

export interface PreauthLinkView {
  id: string;
  authorizationId: string;
  authorizationItemSequence: number;
  appointmentServiceId: string;
  appointmentId: string;
}

const notFound = () =>
  nphiesError(
    ErrorCode.NOT_FOUND,
    NPHIES_REASON.AUTHORIZATION_NOT_FOUND,
    'Authorization not found.',
  );
const invalid = (message: string) =>
  nphiesError(
    ErrorCode.BAD_REQUEST,
    NPHIES_REASON.AUTHORIZATION_INVALID,
    message,
  );
const conflict = (message: string) =>
  nphiesError(
    ErrorCode.CONFLICT,
    NPHIES_REASON.AUTHORIZATION_STATE,
    message,
    {},
    HttpStatus.CONFLICT,
  );

/**
 * Links `preAuthRef` to services and encounters (spec 020, task T112; TXN-CHK014; V2.7 §3.5).
 *
 *   authorization line  <->  appointment service   many to many, in `nphies_authorization_item_links`; the appointment is
 *                                                  the encounter, kept on the link row.
 *   claim               ->   authorizations        `nphies_claims.pre_auth_refs` (the claim's `insurance.preAuthRef[]`);
 *                                                  one claim may name several authorizations and several claims one.
 *
 * Every query names the tenant, a foreign id is a 404 or a refusal that never reveals another clinic's row, and a link
 * never crosses tenants (a database trigger refuses it as well). A link needs the appointment to belong to the SAME
 * patient as the authorization. Nothing here sends anything to NPHIES.
 */
@Injectable()
export class PreauthLinkService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async linkServices(
    tenantId: string,
    actorUserId: string | null,
    authorizationId: string,
    links: PreauthLinkInput[],
  ): Promise<PreauthLinkView[]> {
    if (!Array.isArray(links) || links.length === 0) {
      throw invalid('At least one link is required.');
    }
    if (links.length > 200) throw invalid('At most 200 links per call.');
    const authorization = await this.loadAuthorization(
      tenantId,
      authorizationId,
    );
    if (authorization.status === 'CANCELLED') {
      throw conflict('A cancelled authorization cannot be linked to services.');
    }

    const resolved: Array<{
      itemId: string;
      sequence: number;
      serviceId: string;
      appointmentId: string;
    }> = [];
    for (const l of links) {
      if (
        !Number.isInteger(l.authorizationItemSequence) ||
        !isUuid(l.appointmentServiceId)
      ) {
        throw invalid(
          'A link needs an item sequence and an appointment service id.',
        );
      }
      const [item] = await this.dataSource.query(
        `SELECT id FROM nphies_authorization_items WHERE "tenantId" = $1 AND authorization_id = $2 AND sequence = $3`,
        [tenantId, authorizationId, l.authorizationItemSequence],
      );
      if (!item)
        throw invalid(
          `The authorization has no line ${l.authorizationItemSequence}.`,
        );
      const [service] = await this.dataSource.query(
        `SELECT s.id, s."appointmentId" AS appointment_id, a."customerId" AS customer_id
           FROM appointment_services s JOIN appointments a ON a.id = s."appointmentId" AND a."tenantId" = s."tenantId"
          WHERE s.id = $1 AND s."tenantId" = $2`,
        [l.appointmentServiceId, tenantId],
      );
      // The same answer for "no such service" and "a service of another clinic": the id's existence is never revealed.
      if (!service) throw invalid('The appointment service was not found.');
      if (service.customer_id !== authorization.customer_id) {
        throw conflict(
          'The appointment belongs to another patient than the authorization.',
        );
      }
      resolved.push({
        itemId: item.id,
        sequence: l.authorizationItemSequence,
        serviceId: service.id,
        appointmentId: service.appointment_id,
      });
    }

    const out: PreauthLinkView[] = [];
    for (const r of resolved) {
      const inserted = returnedRows<{ id: string }>(
        await this.dataSource.query(
          `INSERT INTO nphies_authorization_item_links ("tenantId", authorization_item_id, appointment_service_id, appointment_id, created_by_user_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (authorization_item_id, appointment_service_id) DO NOTHING RETURNING id`,
          [tenantId, r.itemId, r.serviceId, r.appointmentId, actorUserId],
        ),
      );
      const id =
        inserted[0]?.id ??
        (
          await this.dataSource.query(
            `SELECT id FROM nphies_authorization_item_links WHERE "tenantId" = $1 AND authorization_item_id = $2 AND appointment_service_id = $3`,
            [tenantId, r.itemId, r.serviceId],
          )
        )[0].id;
      out.push({
        id,
        authorizationId,
        authorizationItemSequence: r.sequence,
        appointmentServiceId: r.serviceId,
        appointmentId: r.appointmentId,
      });
    }
    return out;
  }

  async unlink(tenantId: string, linkId: string): Promise<void> {
    if (!isUuid(linkId)) throw notFound();
    const removed = returnedRows<{ id: string }>(
      await this.dataSource.query(
        `DELETE FROM nphies_authorization_item_links WHERE id = $1 AND "tenantId" = $2 RETURNING id`,
        [linkId, tenantId],
      ),
    );
    if (removed.length === 0) throw notFound();
  }

  async linksOfAuthorization(
    tenantId: string,
    authorizationId: string,
  ): Promise<PreauthLinkView[]> {
    await this.loadAuthorization(tenantId, authorizationId);
    return this.linkRows(`i.authorization_id = $2`, [
      tenantId,
      authorizationId,
    ]);
  }

  /** Every authorization line linked to a service of this appointment (the encounter). */
  async linksOfAppointment(
    tenantId: string,
    appointmentId: string,
  ): Promise<PreauthLinkView[]> {
    if (!isUuid(appointmentId)) return [];
    return this.linkRows(`l.appointment_id = $2`, [tenantId, appointmentId]);
  }

  /** The claims of this clinic whose `insurance.preAuthRef[]` names the authorization's reference. */
  async claimsOfAuthorization(
    tenantId: string,
    authorizationId: string,
  ): Promise<Array<{ claimId: string; status: string }>> {
    const authorization = await this.loadAuthorization(
      tenantId,
      authorizationId,
    );
    const preAuthRef = await this.preAuthRefOf(tenantId, authorization);
    if (!preAuthRef) return [];
    const rows = await this.dataSource.query(
      `SELECT id, status FROM nphies_claims WHERE "tenantId" = $1 AND $2 = ANY(pre_auth_refs) ORDER BY created_at, id`,
      [tenantId, preAuthRef],
    );
    return rows.map((r: { id: string; status: string }) => ({
      claimId: r.id,
      status: r.status,
    }));
  }

  /** The authorizations (latest version of each chain) a claim of this clinic refers to through its `preAuthRef[]`. */
  async authorizationsOfClaim(
    tenantId: string,
    claimId: string,
  ): Promise<
    Array<{ authorizationId: string; versionNo: number; preAuthRef: string }>
  > {
    if (!isUuid(claimId)) return [];
    const [claim] = await this.dataSource.query(
      `SELECT pre_auth_refs FROM nphies_claims WHERE id = $1 AND "tenantId" = $2`,
      [claimId, tenantId],
    );
    if (!claim) return [];
    return this.resolveRefs(tenantId, (claim.pre_auth_refs ?? []) as string[]);
  }

  /**
   * A claim may name only references that resolve to an ADJUDICATED authorization of the SAME clinic and patient. A
   * foreign, unknown or not-yet-adjudicated reference is refused, and the answer never says which case it was.
   */
  async assertClaimRefs(
    tenantId: string,
    customerId: string,
    preAuthRefs: string[],
  ): Promise<void> {
    const wanted = [...new Set(preAuthRefs)];
    if (wanted.length === 0) return;
    const rows = await this.dataSource.query(
      `SELECT DISTINCT ad.pre_auth_ref
         FROM nphies_adjudications ad
         JOIN nphies_authorizations a ON a.id = ad.subject_id AND a."tenantId" = ad."tenantId"
        WHERE ad."tenantId" = $1 AND ad.subject_type = 'AUTHORIZATION' AND ad.pre_auth_ref = ANY($2)
          AND a.status = 'ADJUDICATED' AND a.customer_id = $3`,
      [tenantId, wanted, customerId],
    );
    if (rows.length !== wanted.length) {
      throw conflict(
        'A pre-authorization reference does not resolve to an adjudicated authorization of this patient.',
      );
    }
  }

  // --- internals -----------------------------------------------------------------------------------------------------

  private async resolveRefs(
    tenantId: string,
    refs: string[],
  ): Promise<
    Array<{ authorizationId: string; versionNo: number; preAuthRef: string }>
  > {
    if (refs.length === 0) return [];
    const rows = await this.dataSource.query(
      `SELECT DISTINCT ON (ad.pre_auth_ref) a.id, a.version_no, ad.pre_auth_ref
         FROM nphies_adjudications ad
         JOIN nphies_authorizations a ON a.id = ad.subject_id AND a."tenantId" = ad."tenantId"
        WHERE ad."tenantId" = $1 AND ad.subject_type = 'AUTHORIZATION' AND ad.pre_auth_ref = ANY($2)
        ORDER BY ad.pre_auth_ref, a.version_no DESC`,
      [tenantId, refs],
    );
    return rows.map(
      (r: { id: string; version_no: number; pre_auth_ref: string }) => ({
        authorizationId: r.id,
        versionNo: Number(r.version_no),
        preAuthRef: r.pre_auth_ref,
      }),
    );
  }

  private async linkRows(
    condition: string,
    params: unknown[],
  ): Promise<PreauthLinkView[]> {
    const rows = await this.dataSource.query(
      `SELECT l.id, l.appointment_service_id, l.appointment_id, i.authorization_id, i.sequence
         FROM nphies_authorization_item_links l
         JOIN nphies_authorization_items i ON i.id = l.authorization_item_id AND i."tenantId" = l."tenantId"
        WHERE l."tenantId" = $1 AND ${condition} ORDER BY i.sequence, l.created_at, l.id`,
      params,
    );
    return rows.map(
      (r: {
        id: string;
        appointment_service_id: string;
        appointment_id: string;
        authorization_id: string;
        sequence: number;
      }) => ({
        id: r.id,
        authorizationId: r.authorization_id,
        authorizationItemSequence: Number(r.sequence),
        appointmentServiceId: r.appointment_service_id,
        appointmentId: r.appointment_id,
      }),
    );
  }

  private async loadAuthorization(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; status: string; customer_id: string }> {
    const [row] = isUuid(id)
      ? await this.dataSource.query(
          `SELECT id, status, customer_id FROM nphies_authorizations WHERE id = $1 AND "tenantId" = $2`,
          [id, tenantId],
        )
      : [];
    if (!row) throw notFound();
    return row;
  }

  private async preAuthRefOf(
    tenantId: string,
    authorization: { id: string },
  ): Promise<string | null> {
    const [row] = await this.dataSource.query(
      `SELECT pre_auth_ref FROM nphies_adjudications
        WHERE "tenantId" = $1 AND subject_type = 'AUTHORIZATION' AND subject_id = $2 AND pre_auth_ref IS NOT NULL
        ORDER BY (processing_outcome = 'complete') DESC, received_at DESC, created_at DESC LIMIT 1`,
      [tenantId, authorization.id],
    );
    return row?.pre_auth_ref ?? null;
  }
}
