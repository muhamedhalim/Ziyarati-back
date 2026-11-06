import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Appointment } from '../../../entities/Calendar&Appointments/Appointment';
import { AppointmentStatus } from '../../../entities/enums';

/** One bucket of the staff-by-role distribution. */
export interface StaffRoleRow {
  slug: string | null;
  name: string | null;
  members: number;
}

/** Distinct clients a practitioner saw in the window (same appointments `computeStaffPerformance` counts). */
export interface StaffClientsRow {
  staffId: string;
  userId: string;
  clients: number;
}

/** Allow-listed audit-log actions performed by one user in the window. */
export interface StaffActivityRow {
  userId: string;
  name: string | null;
  activities: number;
}

export interface CustomerPeriodRaw {
  newCustomers: number;
  activeCustomers: number;
  engagedCustomers: number;
  newCustomersBooked: number;
}

export interface CustomerTagRow {
  tagId: string;
  name: string;
  color: string | null;
  customers: number;
}

const toInt = (v: unknown): number => Number(v ?? 0);

/**
 * Staff and customer analytics — the SQL behind `GET /analytics/staff/overview`
 * and `GET /analytics/customers/overview`. A second heavy-compute unit beside
 * `AnalyticsAggregationService`, the same arrangement the Patient Journey
 * aggregation already uses; per-staff appointment/revenue/rating figures are
 * NOT recomputed here — `PeopleAnalyticsService` takes them from
 * `AnalyticsAggregationService.computeStaffPerformance`.
 *
 * Every statement is tenant-bound (`"tenantId" = $1`), grouped in SQL (one
 * round trip per figure family, never one per staff member / customer / tag)
 * and filters soft-deleted rows explicitly, because raw SQL does not get
 * TypeORM's `deleted_at` handling for free.
 */
@Injectable()
export class PeopleAggregationService {
  constructor(
    @InjectRepository(Appointment)
    private readonly appointments: Repository<Appointment>,
  ) {}

  private query<T>(sql: string, params: unknown[]): Promise<T[]> {
    return this.appointments.manager.query<T[]>(sql, params);
  }

  // ───────────────────────────────── Staff ──────────────────────────────── //

  /**
   * Active clinic users grouped by role. A user holding several roles counts
   * once per role, so the buckets can sum to more than `total`; `total` is
   * the number of DISTINCT users. Users with no role fall in the `slug: null`
   * bucket. A branch pins both figures to that branch's members.
   */
  async staffByRole(
    tenantId: string,
    branchId: string | undefined,
  ): Promise<{ total: number; byRole: StaffRoleRow[] }> {
    const params: unknown[] = [tenantId];
    let branchClause = '';
    if (branchId) {
      params.push(branchId);
      branchClause = `AND EXISTS (
        SELECT 1 FROM branch_users bu
         WHERE bu."userId" = u.id AND bu."tenantId" = $1 AND bu."branchId" = $2)`;
    }
    const where = `u."tenantId" = $1 AND u.deleted_at IS NULL AND u.is_active = true
        ${branchClause}`;

    const [totalRows, roleRows] = await Promise.all([
      this.query<{ total: string }>(
        `SELECT COUNT(*) AS total FROM users u WHERE ${where}`,
        params,
      ),
      this.query<{ slug: string | null; name: string | null; members: string }>(
        `SELECT r.slug AS slug, r.name AS name, COUNT(DISTINCT u.id) AS members
           FROM users u
           LEFT JOIN user_roles ur ON ur."userId" = u.id
           LEFT JOIN roles r ON r.id = ur."roleId" AND r.deleted_at IS NULL
          WHERE ${where}
          GROUP BY r.slug, r.name
          ORDER BY members DESC, r.name ASC NULLS LAST`,
        params,
      ),
    ]);

    return {
      total: toInt(totalRows[0]?.total),
      byRole: roleRows.map((r) => ({
        slug: r.slug,
        name: r.name,
        members: toInt(r.members),
      })),
    };
  }

  /**
   * Distinct clients per practitioner over the appointments that start in the
   * window — the same appointment set, status-agnostic, that
   * `computeStaffPerformance` counts. Also maps `staffId` -> `userId`, which
   * is what lets the activity figures (keyed by user) join the appointment
   * figures (keyed by staff profile).
   */
  async staffClients(
    tenantId: string,
    branchId: string | undefined,
    start: Date,
    end: Date,
  ): Promise<StaffClientsRow[]> {
    const params: unknown[] = [tenantId, start, end];
    let branchClause = '';
    if (branchId) {
      params.push(branchId);
      branchClause = `AND a."branchId" = $4`;
    }
    const rows = await this.query<{
      staff_id: string;
      user_id: string;
      clients: string;
    }>(
      `SELECT a."staffId" AS staff_id, sp.user_id AS user_id,
              COUNT(DISTINCT a."customerId") AS clients
         FROM appointments a
         JOIN staff_profiles sp ON sp.id = a."staffId"
        WHERE a."tenantId" = $1 AND a.deleted_at IS NULL
          AND a.start_at BETWEEN $2 AND $3
          ${branchClause}
        GROUP BY a."staffId", sp.user_id`,
      params,
    );
    return rows.map((r) => ({
      staffId: r.staff_id,
      userId: r.user_id,
      clients: toInt(r.clients),
    }));
  }

  /**
   * Activity counts per user from `audit_logs`, restricted to `actions` (the
   * Activity page's own allow-list — never a second definition of "activity").
   * Branch-pinned callers see only actions stamped with that branch; clinic-
   * level actions (no branch) belong to the clinic-wide view, exactly as on
   * the Activity page.
   */
  async staffActivity(
    tenantId: string,
    branchId: string | undefined,
    start: Date,
    end: Date,
    actions: readonly string[],
  ): Promise<StaffActivityRow[]> {
    const params: unknown[] = [tenantId, [...actions], start, end];
    let branchClause = '';
    if (branchId) {
      params.push(branchId);
      branchClause = `AND al."branchId" = $5`;
    }
    const rows = await this.query<{
      user_id: string;
      name: string | null;
      activities: string;
    }>(
      `SELECT al."userId" AS user_id, u.full_name AS name, COUNT(*) AS activities
         FROM audit_logs al
         JOIN users u ON u.id = al."userId"
        WHERE al."tenantId" = $1 AND al.action = ANY($2)
          AND al.created_at BETWEEN $3 AND $4
          ${branchClause}
        GROUP BY al."userId", u.full_name`,
      params,
    );
    return rows.map((r) => ({
      userId: r.user_id,
      name: r.name,
      activities: toInt(r.activities),
    }));
  }

  // ─────────────────────────────── Customers ────────────────────────────── //

  /** Live (not soft-deleted) customers. `Customer` has no branch, so this is clinic-wide only. */
  async totalCustomers(tenantId: string): Promise<number> {
    const rows = await this.query<{ total: string }>(
      `SELECT COUNT(*) AS total FROM customers c
        WHERE c."tenantId" = $1 AND c.deleted_at IS NULL`,
      [tenantId],
    );
    return toInt(rows[0]?.total);
  }

  /**
   * The four per-period customer figures in ONE statement (scalar sub-selects)
   * so a period costs one round trip. `branchId` pins the booking- and
   * message-derived figures to that branch; `newCustomers`/`newCustomersBooked`
   * are clinic-wide by nature (no customer-to-branch relation) and the caller
   * discards them for a branch-pinned view.
   *
   *  - active:  distinct live customers with a non-cancelled appointment
   *             starting in the window.
   *  - engaged: distinct live customers who SENT a message in the window.
   *  - newBooked: of the customers created in the window, those that also
   *             have a non-cancelled appointment starting in the window.
   */
  async customerPeriod(
    tenantId: string,
    branchId: string | undefined,
    start: Date,
    end: Date,
  ): Promise<CustomerPeriodRaw> {
    const params: unknown[] = [
      tenantId,
      start,
      end,
      AppointmentStatus.CANCELLED,
    ];
    let apptBranch = '';
    let convJoin = '';
    if (branchId) {
      params.push(branchId);
      apptBranch = `AND a."branchId" = $5`;
      convJoin = `JOIN conversations cv ON cv.id = m."conversationId" AND cv."branchId" = $5`;
    }

    const rows = await this.query<{
      new_customers: string;
      active_customers: string;
      engaged_customers: string;
      new_customers_booked: string;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM customers c
           WHERE c."tenantId" = $1 AND c.deleted_at IS NULL
             AND c.created_at BETWEEN $2 AND $3) AS new_customers,
         (SELECT COUNT(DISTINCT a."customerId") FROM appointments a
            JOIN customers c ON c.id = a."customerId" AND c.deleted_at IS NULL
           WHERE a."tenantId" = $1 AND a.deleted_at IS NULL
             AND a.status <> $4 AND a.start_at BETWEEN $2 AND $3
             ${apptBranch}) AS active_customers,
         (SELECT COUNT(DISTINCT m."senderCustomerId") FROM messages m
            ${convJoin}
            JOIN customers c ON c.id = m."senderCustomerId" AND c.deleted_at IS NULL
           WHERE m."tenantId" = $1 AND m.sender_type = 'CUSTOMER'
             AND m.created_at BETWEEN $2 AND $3) AS engaged_customers,
         (SELECT COUNT(DISTINCT a."customerId") FROM appointments a
            JOIN customers c ON c.id = a."customerId" AND c.deleted_at IS NULL
           WHERE a."tenantId" = $1 AND a.deleted_at IS NULL
             AND a.status <> $4 AND a.start_at BETWEEN $2 AND $3
             AND c.created_at BETWEEN $2 AND $3
             ${apptBranch}) AS new_customers_booked`,
      params,
    );
    const r = rows[0];
    return {
      newCustomers: toInt(r?.new_customers),
      activeCustomers: toInt(r?.active_customers),
      engagedCustomers: toInt(r?.engaged_customers),
      newCustomersBooked: toInt(r?.new_customers_booked),
    };
  }

  /**
   * Customers per tag (a customer with several tags is counted under each) and
   * how many live customers carry at least one tag. A snapshot of the CURRENT
   * tagging, not a period figure — tags carry no history.
   */
  async tagDistribution(
    tenantId: string,
  ): Promise<{ tags: CustomerTagRow[]; tagged: number }> {
    const [tagRows, taggedRows] = await Promise.all([
      this.query<{
        tag_id: string;
        name: string;
        color: string | null;
        customers: string;
      }>(
        `SELECT t.id AS tag_id, t.name AS name, t.color AS color,
                COUNT(DISTINCT c.id) AS customers
           FROM customer_tags t
           LEFT JOIN customer_tag_relations ctr ON ctr."tagId" = t.id
           LEFT JOIN customers c
                  ON c.id = ctr."customerId" AND c.deleted_at IS NULL
                 AND c."tenantId" = $1
          WHERE t."tenantId" = $1
          GROUP BY t.id, t.name, t.color
          ORDER BY customers DESC, t.name ASC`,
        [tenantId],
      ),
      this.query<{ tagged: string }>(
        `SELECT COUNT(DISTINCT c.id) AS tagged
           FROM customer_tag_relations ctr
           JOIN customer_tags t ON t.id = ctr."tagId" AND t."tenantId" = $1
           JOIN customers c ON c.id = ctr."customerId"
                           AND c."tenantId" = $1 AND c.deleted_at IS NULL`,
        [tenantId],
      ),
    ]);
    return {
      tags: tagRows.map((r) => ({
        tagId: r.tag_id,
        name: r.name,
        color: r.color,
        customers: toInt(r.customers),
      })),
      tagged: toInt(taggedRows[0]?.tagged),
    };
  }
}
