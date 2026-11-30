import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import {
  BranchScope,
  BranchScopeService,
} from '../../core/branch-scope/branch-scope.service';
import { ErrorCode } from '../../common/errors';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { NPHIES_REASON, nphiesError } from './nphies.errors';

/**
 * Branch narrowing for NPHIES records (spec 020, MT-CHK007, Constitution LXXVIII; task T198).
 *
 * A branch-restricted principal (`isBranchRestricted`, for example a branch manager) sees only the records of the branches it is
 * assigned to. A record outside that scope is a 404, indistinguishable from a missing one, exactly like a foreign tenant's
 * record. Tenant-wide roles are never narrowed. The decision itself is `BranchScopeService`'s: this class only applies it to the
 * three NPHIES tables that carry a `branchId`.
 */
export type NphiesBranchTable =
  | 'nphies_claims'
  | 'nphies_authorizations'
  | 'nphies_eligibility_checks';

const NOT_FOUND: Record<NphiesBranchTable, () => Error> = {
  nphies_claims: () =>
    nphiesError(
      ErrorCode.NOT_FOUND,
      NPHIES_REASON.CLAIM_NOT_FOUND,
      'Claim not found.',
    ),
  nphies_authorizations: () =>
    nphiesError(
      ErrorCode.NOT_FOUND,
      NPHIES_REASON.AUTHORIZATION_NOT_FOUND,
      'Authorization not found.',
    ),
  nphies_eligibility_checks: () =>
    nphiesError(
      ErrorCode.NOT_FOUND,
      NPHIES_REASON.ELIGIBILITY_NOT_FOUND,
      'Eligibility check not found.',
    ),
};

@Injectable()
export class NphiesBranchScopeService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly branchScope: BranchScopeService,
  ) {}

  scopeFor(tenantId: string, user: AuthenticatedUser): Promise<BranchScope> {
    return this.branchScope.resolve(tenantId, user);
  }

  /**
   * The branch ids a list must be narrowed to, or `null` for a tenant-wide principal. An empty array means "restricted, assigned
   * to no branch": the list is empty (fail closed).
   */
  async listBranchIds(
    tenantId: string,
    user: AuthenticatedUser,
  ): Promise<string[] | null> {
    return (await this.scopeFor(tenantId, user)).branchIds;
  }

  /**
   * 404 unless the record (a) belongs to this tenant and (b), for a restricted principal, belongs to one of its branches. A
   * tenant-wide principal returns without a query: the service's own tenant-scoped load decides existence as before.
   */
  async assertRecordInScope(
    table: NphiesBranchTable,
    tenantId: string,
    id: string,
    user: AuthenticatedUser,
  ): Promise<void> {
    const scope = await this.scopeFor(tenantId, user);
    if (scope.branchIds === null) return;
    const rows: Array<{ branchId: string | null }> =
      await this.dataSource.query(
        `SELECT "branchId" FROM ${table} WHERE id = $1 AND "tenantId" = $2`,
        [id, tenantId],
      );
    if (
      rows.length === 0 ||
      !this.branchScope.isAllowed(scope, rows[0].branchId)
    ) {
      throw NOT_FOUND[table]();
    }
  }

  /** The same rule for a record about to be created from an appointment: an out-of-scope appointment is a 404. */
  async assertAppointmentInScope(
    tenantId: string,
    appointmentId: string,
    user: AuthenticatedUser,
  ): Promise<void> {
    const scope = await this.scopeFor(tenantId, user);
    if (scope.branchIds === null) return;
    const rows: Array<{ branchId: string | null }> =
      await this.dataSource.query(
        `SELECT "branchId" FROM appointments WHERE id = $1 AND "tenantId" = $2`,
        [appointmentId, tenantId],
      );
    if (
      rows.length === 0 ||
      !this.branchScope.isAllowed(scope, rows[0].branchId)
    ) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.CLAIM_NOT_FOUND,
        'Appointment not found.',
      );
    }
  }
}
