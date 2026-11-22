/**
 * Finance oracle seed (spec 018, task T002) — a deterministic, idempotent data
 * set that reproduces quickstart S1–S2 for the Financial Management tests.
 *
 * Two clinics (clinic B exists only to prove isolation). Clinic A has three
 * branches — Riyadh and Jeddah (Asia/Riyadh) and Cairo (Africa/Cairo, a different
 * timezone) — and one user per role: Owner, Manager, Branch manager (assigned to
 * Riyadh), Receptionist, two Doctors and a Nurse. Every row has a FIXED id, so a
 * second run inserts nothing (`ON CONFLICT DO NOTHING`).
 *
 * Scenario map (money in SAR unless noted; windows are clinic-local days):
 *
 *   NOVEMBER 2026 — quickstart S1 / S2
 *     V1  Riyadh   300  completed 2026-11-03   invoice 300 (issued 11-03)
 *                      paid 200 cash on 11-03, refunded 50 on 11-05
 *                      → S1: collected 150, the 50 is a collection reversal; S2.1: balance due 150
 *     V2  Riyadh   300  completed 2026-11-04   invoice 300 issued 2026-10-06 (45 days before
 *                      2026-11-20) UNPAID → S2: aging bucket 31–60
 *     V3  Riyadh   250  completed 2026-11-05   promo: pre-promotion value 300 (discount 50)
 *                      NO invoice → "completed, not invoiced"
 *     ⇒ gross sales 900, discounts 50, net sales 850; gross collections 200; refunds 50;
 *       collected revenue 150
 *     USD payment of 80 on 2026-11-07 (other currency → excluded and disclosed)
 *
 *   OCTOBER 2026
 *     V6  Riyadh   300  completed 2026-10-15   INSURANCE visit, no payment → insurance-covered,
 *                      not a patient receivable (kept out of November so S1's totals stay exact)
 *
 *   DECEMBER 2026 — quickstart S1.3a / S1.4 / S2.2
 *     V4  Jeddah   300  completed 2026-12-03   invoice 300, paid 300 on 12-03 (FULLY paid),
 *                      refunded 30 on 12-04 → a credit / SALES refund (OD-2, OD-12); balance 0
 *     V1's payment refunded 20 more on 2026-12-02 → November is unchanged, December's
 *                      collected revenue carries −20 (S1.4)
 *
 *   Cairo branch (timezone Africa/Cairo): a completed 100 visit at 2026-11-30T22:30Z, which is
 *   already 2026-12-01 in Cairo (00:30 local) — the timezone-boundary case.
 *
 *   Clinic B: one completed 100 visit with a 100 payment — must never appear in clinic A's figures.
 *
 * The expected figures live in `finance-oracle.expected.ts`, written as independent SQL over
 * these rows — never by calling the services under test.
 */
import type { DataSource, QueryRunner } from 'typeorm';

/** Fixed, valid v4-shaped uuid: `fixedId(1)` → 0f1a0000-0000-4000-8000-000000000001. */
export const fixedId = (n: number): string =>
  `0f1a0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

export const ORACLE = {
  tenantA: fixedId(1),
  tenantB: fixedId(2),
  slugA: 'fin-oracle-a',
  slugB: 'fin-oracle-b',
  branch: {
    riyadh: fixedId(10),
    jeddah: fixedId(11),
    cairo: fixedId(12),
    bMain: fixedId(13),
  },
  user: {
    owner: fixedId(20),
    manager: fixedId(21),
    branchManager: fixedId(22),
    receptionist: fixedId(23),
    doctor1: fixedId(24),
    doctor2: fixedId(25),
    nurse: fixedId(26),
    bOwner: fixedId(27),
  },
  staff: { doctor1: fixedId(30), doctor2: fixedId(31), bDoctor: fixedId(32) },
  service: { plain: fixedId(40), promo: fixedId(41), bPlain: fixedId(42) },
  customer: { p1: fixedId(50), p2: fixedId(51), bP1: fixedId(52) },
  appt: {
    v1: fixedId(60),
    v2: fixedId(61),
    v3: fixedId(62),
    v4: fixedId(63),
    v6: fixedId(64),
    cairo: fixedId(65),
    bV1: fixedId(66),
  },
  payment: {
    v1: fixedId(70),
    v4: fixedId(71),
    usd: fixedId(72),
    bV1: fixedId(73),
  },
  refund: { v1a: fixedId(80), v1b: fixedId(81), v4: fixedId(82) },
  invoice: {
    v1: fixedId(90),
    v2: fixedId(91),
    v4: fixedId(92),
    bV1: fixedId(93),
  },
} as const;

export type OracleIds = typeof ORACLE;

const SYSTEM_ROLES = [
  ['owner', 'owner'],
  ['manager', 'manager'],
  ['branchManager', 'branch_manager'],
  ['receptionist', 'receptionist'],
  ['doctor1', 'doctor'],
  ['doctor2', 'doctor'],
  ['nurse', 'nurse'],
] as const;

async function hasTable(q: QueryRunner, table: string): Promise<boolean> {
  const rows = await q.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = $1`,
    [table],
  );
  return rows.length > 0;
}

async function hasColumn(
  q: QueryRunner,
  table: string,
  column: string,
): Promise<boolean> {
  const rows = await q.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`,
    [table, column],
  );
  return rows.length > 0;
}

/**
 * Loads the oracle data set. Safe to call any number of times: rows are keyed by
 * fixed ids and re-inserting changes nothing. Requires a migrated database that
 * ran the RBAC seed (the system roles must exist).
 */
export async function seedFinanceOracle(ds: DataSource): Promise<OracleIds> {
  const qr = ds.createQueryRunner();
  await qr.connect();
  try {
    await qr.startTransaction();
    const q = (sql: string, params: unknown[] = []) => qr.query(sql, params);
    const refundHasCompletedAt = await hasColumn(qr, 'refunds', 'completed_at');
    const hasLines = await hasTable(qr, 'consultation_sale_lines');
    const hasBalanceDue = await hasColumn(qr, 'invoices', 'balance_due');

    // ── tenants + settings ────────────────────────────────────────────────
    for (const [id, slug, name] of [
      [ORACLE.tenantA, ORACLE.slugA, 'Finance Oracle A'],
      [ORACLE.tenantB, ORACLE.slugB, 'Finance Oracle B'],
    ] as const) {
      await q(
        `INSERT INTO tenants (id, name, slug, contact_email, approval_status, is_active, created_at)
         VALUES ($1,$2,$3,$4,'APPROVED',true, '2026-01-01T00:00:00Z') ON CONFLICT (id) DO NOTHING`,
        [id, name, slug, `${slug}@example.test`],
      );
      await q(
        `INSERT INTO tenant_settings (tenant_id, currency, payment_required)
         SELECT $1, 'SAR', true WHERE NOT EXISTS (SELECT 1 FROM tenant_settings WHERE tenant_id = $1)`,
        [id],
      );
    }

    // ── branches ──────────────────────────────────────────────────────────
    for (const [id, tenantId, name, tz] of [
      [ORACLE.branch.riyadh, ORACLE.tenantA, 'Riyadh', 'Asia/Riyadh'],
      [ORACLE.branch.jeddah, ORACLE.tenantA, 'Jeddah', 'Asia/Riyadh'],
      [ORACLE.branch.cairo, ORACLE.tenantA, 'Cairo', 'Africa/Cairo'],
      [ORACLE.branch.bMain, ORACLE.tenantB, 'B Main', 'Asia/Riyadh'],
    ] as const) {
      await q(
        `INSERT INTO branches (id, "tenantId", name, timezone, is_active) VALUES ($1,$2,$3,$4,true)
         ON CONFLICT (id) DO NOTHING`,
        [id, tenantId, name, tz],
      );
    }

    // ── users (one per role) + role links + branch membership ─────────────
    const users: Array<[string, string, string]> = [
      [ORACLE.user.owner, ORACLE.tenantA, 'owner'],
      [ORACLE.user.manager, ORACLE.tenantA, 'manager'],
      [ORACLE.user.branchManager, ORACLE.tenantA, 'branchmanager'],
      [ORACLE.user.receptionist, ORACLE.tenantA, 'receptionist'],
      [ORACLE.user.doctor1, ORACLE.tenantA, 'doctor1'],
      [ORACLE.user.doctor2, ORACLE.tenantA, 'doctor2'],
      [ORACLE.user.nurse, ORACLE.tenantA, 'nurse'],
      [ORACLE.user.bOwner, ORACLE.tenantB, 'b-owner'],
    ];
    for (const [id, tenantId, label] of users) {
      await q(
        `INSERT INTO users (id, email, full_name, is_active, "tenantId") VALUES ($1,$2,$3,true,$4)
         ON CONFLICT (id) DO NOTHING`,
        [id, `fin-oracle-${label}@example.test`, `Oracle ${label}`, tenantId],
      );
    }
    const roleLinks: Array<[string, string]> = [
      ...SYSTEM_ROLES.map(
        ([key, slug]) => [ORACLE.user[key], slug] as [string, string],
      ),
      [ORACLE.user.bOwner, 'owner'],
    ];
    for (const [userId, roleSlug] of roleLinks) {
      await q(
        `INSERT INTO user_roles ("userId","roleId")
         SELECT $1, r.id FROM roles r WHERE r.slug = $2 AND r."tenantId" IS NULL
         ON CONFLICT DO NOTHING`,
        [userId, roleSlug],
      );
    }
    await q(
      `INSERT INTO branch_users ("tenantId","branchId","userId", is_primary)
       SELECT $1,$2,$3,true WHERE NOT EXISTS (
         SELECT 1 FROM branch_users WHERE "branchId" = $2 AND "userId" = $3)`,
      [ORACLE.tenantA, ORACLE.branch.riyadh, ORACLE.user.branchManager],
    );

    // ── doctors' staff profiles ───────────────────────────────────────────
    for (const [id, tenantId, userId, slug] of [
      [
        ORACLE.staff.doctor1,
        ORACLE.tenantA,
        ORACLE.user.doctor1,
        'fin-oracle-dr1',
      ],
      [
        ORACLE.staff.doctor2,
        ORACLE.tenantA,
        ORACLE.user.doctor2,
        'fin-oracle-dr2',
      ],
      [
        ORACLE.staff.bDoctor,
        ORACLE.tenantB,
        ORACLE.user.bOwner,
        'fin-oracle-bdr',
      ],
    ] as const) {
      await q(
        `INSERT INTO staff_profiles (id, "tenantId", user_id, public_slug, is_available_for_booking)
         VALUES ($1,$2,$3,$4,true) ON CONFLICT (id) DO NOTHING`,
        [id, tenantId, userId, slug],
      );
    }

    // ── services: one plain, one with a live promotion (300 → 250) ────────
    await q(
      `INSERT INTO services (id, "tenantId", name, public_slug, duration_minutes, base_price, is_active)
       VALUES ($1,$2,'Consultation','fin-oracle-plain',30,300,true) ON CONFLICT (id) DO NOTHING`,
      [ORACLE.service.plain, ORACLE.tenantA],
    );
    await q(
      `INSERT INTO services (id, "tenantId", name, public_slug, duration_minutes, base_price, promo_price,
                             promo_starts_at, promo_ends_at, is_active)
       VALUES ($1,$2,'Promo consultation','fin-oracle-promo',30,300,250,
               '2026-10-01T00:00:00Z','2026-12-31T00:00:00Z',true) ON CONFLICT (id) DO NOTHING`,
      [ORACLE.service.promo, ORACLE.tenantA],
    );
    await q(
      `INSERT INTO services (id, "tenantId", name, public_slug, duration_minutes, base_price, is_active)
       VALUES ($1,$2,'B Consultation','fin-oracle-bplain',30,100,true) ON CONFLICT (id) DO NOTHING`,
      [ORACLE.service.bPlain, ORACLE.tenantB],
    );

    // ── patients ──────────────────────────────────────────────────────────
    for (const [id, tenantId, name, phone] of [
      [ORACLE.customer.p1, ORACLE.tenantA, 'Oracle Patient 1', '+966500000011'],
      [ORACLE.customer.p2, ORACLE.tenantA, 'Oracle Patient 2', '+966500000012'],
      [ORACLE.customer.bP1, ORACLE.tenantB, 'B Patient 1', '+966500000013'],
    ] as const) {
      await q(
        `INSERT INTO customers (id, "tenantId", full_name, phone) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
        [id, tenantId, name, phone],
      );
    }

    // ── visits (COMPLETED) with their service line and sale ───────────────
    type Visit = {
      id: string;
      tenantId: string;
      branchId: string;
      customerId: string;
      staffId: string;
      serviceId: string;
      completedAt: string;
      price: number;
      original: number;
      paymentStatus: string;
    };
    const visits: Visit[] = [
      {
        id: ORACLE.appt.v1,
        tenantId: ORACLE.tenantA,
        branchId: ORACLE.branch.riyadh,
        customerId: ORACLE.customer.p1,
        staffId: ORACLE.staff.doctor1,
        serviceId: ORACLE.service.plain,
        completedAt: '2026-11-03T08:00:00Z',
        price: 300,
        original: 300,
        paymentStatus: 'PARTIALLY_REFUNDED',
      },
      {
        id: ORACLE.appt.v2,
        tenantId: ORACLE.tenantA,
        branchId: ORACLE.branch.riyadh,
        customerId: ORACLE.customer.p2,
        staffId: ORACLE.staff.doctor1,
        serviceId: ORACLE.service.plain,
        completedAt: '2026-11-04T08:00:00Z',
        price: 300,
        original: 300,
        paymentStatus: 'UNPAID',
      },
      {
        id: ORACLE.appt.v3,
        tenantId: ORACLE.tenantA,
        branchId: ORACLE.branch.riyadh,
        customerId: ORACLE.customer.p1,
        staffId: ORACLE.staff.doctor2,
        serviceId: ORACLE.service.promo,
        completedAt: '2026-11-05T08:00:00Z',
        price: 250,
        original: 300,
        paymentStatus: 'UNPAID',
      },
      {
        id: ORACLE.appt.v6,
        tenantId: ORACLE.tenantA,
        branchId: ORACLE.branch.riyadh,
        customerId: ORACLE.customer.p2,
        staffId: ORACLE.staff.doctor2,
        serviceId: ORACLE.service.plain,
        completedAt: '2026-10-15T08:00:00Z',
        price: 300,
        original: 300,
        paymentStatus: 'INSURANCE',
      },
      {
        id: ORACLE.appt.v4,
        tenantId: ORACLE.tenantA,
        branchId: ORACLE.branch.jeddah,
        customerId: ORACLE.customer.p1,
        staffId: ORACLE.staff.doctor1,
        serviceId: ORACLE.service.plain,
        completedAt: '2026-12-03T08:00:00Z',
        price: 300,
        original: 300,
        paymentStatus: 'PARTIALLY_REFUNDED',
      },
      {
        id: ORACLE.appt.cairo,
        tenantId: ORACLE.tenantA,
        branchId: ORACLE.branch.cairo,
        customerId: ORACLE.customer.p2,
        staffId: ORACLE.staff.doctor2,
        serviceId: ORACLE.service.plain,
        completedAt: '2026-11-30T22:30:00Z',
        price: 100,
        original: 100,
        paymentStatus: 'UNPAID',
      },
      {
        id: ORACLE.appt.bV1,
        tenantId: ORACLE.tenantB,
        branchId: ORACLE.branch.bMain,
        customerId: ORACLE.customer.bP1,
        staffId: ORACLE.staff.bDoctor,
        serviceId: ORACLE.service.bPlain,
        completedAt: '2026-11-03T09:00:00Z',
        price: 100,
        original: 100,
        paymentStatus: 'PAID',
      },
    ];
    for (const v of visits) {
      await q(
        `INSERT INTO appointments (id, "tenantId","branchId","customerId","staffId", start_at, end_at, completed_at,
                                   status, payment_status, total_amount, currency, booked_timezone)
         VALUES ($1,$2,$3,$4,$5, $6::timestamptz - interval '30 minutes', $6::timestamptz, $6::timestamptz,
                 'COMPLETED', $7, $8, 'SAR', 'Asia/Riyadh') ON CONFLICT (id) DO NOTHING`,
        [
          v.id,
          v.tenantId,
          v.branchId,
          v.customerId,
          v.staffId,
          v.completedAt,
          v.paymentStatus,
          v.price,
        ],
      );
      await q(
        `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, original_price, duration_minutes)
         SELECT $1,$2,$3,$4,$5,30 WHERE NOT EXISTS (
           SELECT 1 FROM appointment_services WHERE "appointmentId" = $2 AND "serviceId" = $3)`,
        [v.tenantId, v.id, v.serviceId, v.price, v.original],
      );
      // The insurance visit is a real sale too (revenue is recognised; it just isn't a patient receivable).
      await q(
        `INSERT INTO consultation_sales ("tenantId","branchId","appointmentId", staff_id, service_id,
                                         amount, original_amount, currency, source_channel, recognized_at)
         SELECT $1,$2,$3,$4,$5,$6,$7,'SAR','STAFF',$8::timestamptz
          WHERE NOT EXISTS (SELECT 1 FROM consultation_sales WHERE "appointmentId" = $3)`,
        [
          v.tenantId,
          v.branchId,
          v.id,
          v.staffId,
          v.serviceId,
          v.price,
          v.original,
          v.completedAt,
        ],
      );
      // The stored allocation of the sale over its service line (one line per visit here).
      if (hasLines) {
        await q(
          `INSERT INTO consultation_sale_lines ("tenantId","saleId","appointmentServiceId","serviceId",
                                                 original_amount, amount, currency)
           SELECT cs."tenantId", cs.id, aps.id, aps."serviceId", COALESCE(aps.original_price, aps.price), cs.amount, cs.currency
             FROM consultation_sales cs
             JOIN appointment_services aps ON aps."appointmentId" = cs."appointmentId"
            WHERE cs."appointmentId" = $1
           ON CONFLICT DO NOTHING`,
          [v.id],
        );
      }
    }

    // ── invoices ──────────────────────────────────────────────────────────
    const invoices: Array<
      [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        number,
        number,
        string,
      ]
    > = [
      // id, tenant, appointment, customer, branch, number, issuedAt, total, paid, payment_status
      [
        ORACLE.invoice.v1,
        ORACLE.tenantA,
        ORACLE.appt.v1,
        ORACLE.customer.p1,
        ORACLE.branch.riyadh,
        'ORC-0001',
        '2026-11-03T08:00:00Z',
        300,
        200,
        'PARTIALLY_PAID',
      ],
      [
        ORACLE.invoice.v2,
        ORACLE.tenantA,
        ORACLE.appt.v2,
        ORACLE.customer.p2,
        ORACLE.branch.riyadh,
        'ORC-0002',
        '2026-10-06T08:00:00Z',
        300,
        0,
        'UNPAID',
      ],
      [
        ORACLE.invoice.v4,
        ORACLE.tenantA,
        ORACLE.appt.v4,
        ORACLE.customer.p1,
        ORACLE.branch.jeddah,
        'ORC-0003',
        '2026-12-03T08:00:00Z',
        300,
        300,
        'PAID',
      ],
      [
        ORACLE.invoice.bV1,
        ORACLE.tenantB,
        ORACLE.appt.bV1,
        ORACLE.customer.bP1,
        ORACLE.branch.bMain,
        'ORB-0001',
        '2026-11-03T09:00:00Z',
        100,
        100,
        'PAID',
      ],
    ];
    for (const [
      id,
      tenantId,
      appt,
      customer,
      branch,
      number,
      issuedAt,
      total,
      paid,
      status,
    ] of invoices) {
      await q(
        `INSERT INTO invoices (id, "tenantId","appointmentId","customerId","branchId", invoice_number, currency,
                               status, total_amount, subtotal_amount, paid_amount, payment_status, source, issued_at)
         VALUES ($1,$2,$3,$4,$5,$6,'SAR','OPEN',$7,$7,$8,$9,'VISIT',$10) ON CONFLICT (id) DO NOTHING`,
        [
          id,
          tenantId,
          appt,
          customer,
          branch,
          number,
          total,
          paid,
          status,
          issuedAt,
        ],
      );
    }

    // ── payments and refunds ──────────────────────────────────────────────
    const payment = (
      id: string,
      tenantId: string,
      branchId: string,
      apptId: string | null,
      customerId: string,
      invoiceId: string | null,
      amount: number,
      refunded: number,
      status: string,
      paidAt: string,
      currency = 'SAR',
      gateway = 'counter',
    ) =>
      q(
        `INSERT INTO payments (id, "tenantId","branchId","appointmentId","customerId","invoiceId", amount, refunded_amount,
                               platform_fee, status, purpose, currency, gateway, payment_method, paid_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,'BOOKING',$10,$11,'cash',$12::timestamptz,$12::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [
          id,
          tenantId,
          branchId,
          apptId,
          customerId,
          invoiceId,
          amount,
          refunded,
          status,
          currency,
          gateway,
          paidAt,
        ],
      );
    await payment(
      ORACLE.payment.v1,
      ORACLE.tenantA,
      ORACLE.branch.riyadh,
      ORACLE.appt.v1,
      ORACLE.customer.p1,
      ORACLE.invoice.v1,
      200,
      70,
      'PARTIALLY_REFUNDED',
      '2026-11-03T08:30:00Z',
    );
    await payment(
      ORACLE.payment.v4,
      ORACLE.tenantA,
      ORACLE.branch.jeddah,
      ORACLE.appt.v4,
      ORACLE.customer.p1,
      ORACLE.invoice.v4,
      300,
      30,
      'PARTIALLY_REFUNDED',
      '2026-12-03T08:30:00Z',
    );
    await payment(
      ORACLE.payment.usd,
      ORACLE.tenantA,
      ORACLE.branch.riyadh,
      null,
      ORACLE.customer.p2,
      null,
      80,
      0,
      'PAID',
      '2026-11-07T10:00:00Z',
      'USD',
      'tap',
    );
    await payment(
      ORACLE.payment.bV1,
      ORACLE.tenantB,
      ORACLE.branch.bMain,
      ORACLE.appt.bV1,
      ORACLE.customer.bP1,
      ORACLE.invoice.bV1,
      100,
      0,
      'PAID',
      '2026-11-03T09:30:00Z',
    );

    const refund = (
      id: string,
      tenantId: string,
      paymentId: string,
      amount: number,
      at: string,
      effect: 'CREDIT' | 'RETURN',
    ) =>
      refundHasCompletedAt
        ? q(
            `INSERT INTO refunds (id, "tenantId","paymentId", amount, status, created_at, completed_at, invoice_effect)
             VALUES ($1,$2,$3,$4,'SUCCEEDED',$5::timestamptz,$5::timestamptz,$6) ON CONFLICT (id) DO NOTHING`,
            [id, tenantId, paymentId, amount, at, effect],
          )
        : q(
            `INSERT INTO refunds (id, "tenantId","paymentId", amount, status, created_at)
             VALUES ($1,$2,$3,$4,'SUCCEEDED',$5::timestamptz) ON CONFLICT (id) DO NOTHING`,
            [id, tenantId, paymentId, amount, at],
          );
    await refund(
      ORACLE.refund.v1a,
      ORACLE.tenantA,
      ORACLE.payment.v1,
      50,
      '2026-11-05T09:00:00Z',
      'RETURN', // V1's invoice was only partly paid: a collection reversal, 150 stays owed
    );
    await refund(
      ORACLE.refund.v1b,
      ORACLE.tenantA,
      ORACLE.payment.v1,
      20,
      '2026-12-02T09:00:00Z',
      'RETURN',
    );
    await refund(
      ORACLE.refund.v4,
      ORACLE.tenantA,
      ORACLE.payment.v4,
      30,
      '2026-12-04T09:00:00Z',
      'CREDIT', // V4's invoice was fully paid: a credit, a sales refund
    );
    // The stored receivable (written by syncInvoiceBalance once that ships): V1 owes 300 − 200 + 70
    // returned = 170 as of now; the oracle's receivable AS OF Nov 20 is 150 (only the 50 had been returned).
    if (hasBalanceDue) {
      await q(`UPDATE invoices SET balance_due = 170 WHERE id = $1`, [ORACLE.invoice.v1]);
      await q(`UPDATE invoices SET balance_due = 300 WHERE id = $1`, [ORACLE.invoice.v2]);
    }

    await qr.commitTransaction();
  } catch (e) {
    if (qr.isTransactionActive) await qr.rollbackTransaction();
    throw e;
  } finally {
    await qr.release();
  }
  return ORACLE;
}

/**
 * Removes everything the oracle seed created. `transactions` and the finance
 * tables are append-only, so this runs under `session_replication_role = replica`
 * (needs a superuser — true for a scratch database).
 */
export async function removeFinanceOracle(ds: DataSource): Promise<void> {
  const qr = ds.createQueryRunner();
  await qr.connect();
  try {
    await qr.startTransaction();
    await qr.query(`SET LOCAL session_replication_role = replica`);
    const tenants = [ORACLE.tenantA, ORACLE.tenantB];
    const tenantTables = await qr.query(
      `SELECT DISTINCT table_name FROM information_schema.columns
        WHERE column_name = 'tenantId' AND table_schema = 'public'
          AND table_name NOT IN ('tenants')`,
    );
    for (const { table_name: t } of tenantTables as Array<{
      table_name: string;
    }>) {
      await qr.query(`DELETE FROM "${t}" WHERE "tenantId" = ANY($1::uuid[])`, [
        tenants,
      ]);
    }
    await qr.query(
      `DELETE FROM tenant_settings WHERE tenant_id = ANY($1::uuid[])`,
      [tenants],
    );
    await qr.query(
      `DELETE FROM user_roles WHERE "userId" IN (SELECT id FROM users WHERE "tenantId" = ANY($1::uuid[]))`,
      [tenants],
    );
    await qr.query(`DELETE FROM users WHERE "tenantId" = ANY($1::uuid[])`, [
      tenants,
    ]);
    await qr.query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [tenants]);
    await qr.commitTransaction();
  } catch (e) {
    if (qr.isTransactionActive) await qr.rollbackTransaction();
    throw e;
  } finally {
    await qr.release();
  }
}
