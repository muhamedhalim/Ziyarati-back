#!/usr/bin/env python3
"""
Deterministic synthetic multi-tenant dataset for index validation
(database indexing audit, completion task: G-03 clone workflow, docs 22).

Reads a catalog snapshot (JSON, produced by `synthetic-index-catalog.sql`
against a database built from migrations) and prints ONE SQL script that
fills an isolated database with realistic, referentially-consistent rows:

  * every generated id is `md5('<table>:<ordinal>')::uuid`, so a re-run gives
    byte-identical data (deterministic seed);
  * every tenant-scoped row of ordinal g belongs to tenant ((g-1) % T) + 1, and
    every foreign key to a tenant-scoped parent picks a parent of the SAME
    tenant, so composite (id, tenantId) foreign keys hold and tenant isolation
    is realistic;
  * foreign keys stay ENFORCED during the load (no session_replication_role
    tricks): a broken reference aborts the script;
  * status / time / soft-delete distributions are skewed per table (OVERRIDES)
    and drawn from hashtext(g), so every tenant gets the same mix (a plain
    `g * k % 100` would give each tenant a single constant status, because a
    tenant's ordinals are all congruent modulo T).

NEVER point the output at Production. The script refuses to run unless the
target database name starts with `ziyarati_perf`.

Usage:
  python scripts/perf/synthetic-index-dataset.py catalog.json [scale] > load.sql
  psql -d ziyarati_perf_x -v ON_ERROR_STOP=1 -f load.sql
"""
import json
import sys
import zlib

T = 200  # tenants
SCALE = float(sys.argv[2]) if len(sys.argv) > 2 else 1.0

# Row counts (multiples of T for tenant-scoped tables, required by the
# tenant-aligned parent formula).
COUNTS = {
    'tenants': T, 'branches': 3 * T, 'users': 30 * T, 'staff_profiles': 10 * T,
    'customers': 500 * T, 'services': 20 * T, 'calendar_slots': 200 * T,
    'appointments': 2000 * T, 'appointment_services': 2500 * T,
    'appointment_history': 2000 * T, 'appointment_reschedules': 200 * T,
    'invoices': 1500 * T, 'payments': 1500 * T, 'refunds': 150 * T,
    'transactions': 1500 * T, 'scheduled_notifications': 2000 * T,
    'notification_logs': 2000 * T, 'audit_logs': 4000 * T,
    'ai_conversations': 300 * T, 'ai_messages': 1500 * T,
    'ai_execution_metrics': 1500 * T, 'clinical_encounters': 500 * T,
    'customer_reviews': 250 * T, 'support_tickets': 25 * T,
    'staff_time_off': 50 * T, 'blocked_slots': 100 * T, 'holidays': 20 * T,
    'email_logs': 1000 * T, 'verification_audit_logs': 500 * T,
    'tenant_specialties': 3 * T, 'email_suppressions': 100 * T,
    'resource_purchases': 100 * T, 'ai_batch_jobs': 100 * T,
    'subscriptions': T, 'conversations': 500 * T, 'api_logs': 1500 * T,
    'in_app_notifications': 1000 * T, 'webhook_endpoints': 2 * T,
    'webhook_deliveries': 500 * T,
}
COUNTS = {k: max(T, int(round(v * SCALE / T)) * T) if k != 'tenants' else T for k, v in COUNTS.items()}

H = lambda s: zlib.crc32(s.encode()) % 997  # stable per-column salt

TS_SPREAD = "(timestamptz '2025-01-01 00:00+00' + (((g::bigint * 7919 + {salt}) % 62000000) * interval '1 second'))"


def dist(weights):
    """CASE expression picking labels by weight (percent) on a hash of g."""
    def build(col_salt, cast):
        acc, parts = 0, []
        for label, w in weights:
            acc += w
            parts.append(f"WHEN (abs(hashtext(g::text || ':{col_salt}')) % 100) < {acc} THEN '{label}'{cast}")
        return 'CASE ' + ' '.join(parts) + f" ELSE '{weights[-1][0]}'{cast} END"
    return ('dist', build, weights)


SOFT_DELETE = lambda pct: ('sql', f"CASE WHEN (abs(hashtext(g::text || ':sd')) % 100) < {pct} THEN " + TS_SPREAD.format(salt=11) + " END")

# Per-table overrides. ('sql', expr) uses `g` (1..N) and {tenant} / {ts};
# ('dist', ...) skews enum/varchar distributions; ('null',) forces NULL;
# ('fkpct', pct) populates a nullable FK for pct % of rows.
OVERRIDES = {
    'tenants': {'slug': ('sql', "'tenant-' || g"), 'contact_email': ('sql', "'owner' || g || '@clinic.test'")},
    'users': {'email': ('sql', "'user' || g || '@clinic.test'")},
    'customers': {'deleted_at': SOFT_DELETE(3), 'email': ('sql', "'patient' || g || '@mail.test'"),
                  'national_id': ('null',), 'national_id_bidx': ('null',), 'national_id_type': ('null',)},
    'staff_profiles': {'national_id': ('null',), 'national_id_type': ('null',), 'user_id': ('fkpct', 100)},
    'appointments': {
        # Non-overlapping per staff (EXCLUDE appointments_no_overlap): staff k
        # of a tenant gets slots n = 0,1,2…, 27 h apart, 30 min long.
        'start_at': ('sql', f"timestamptz '2026-07-01 08:00+00' - interval '300 days' + (((g - 1) / ({T} * 10)) * interval '27 hours')"),
        'end_at': ('sql', f"timestamptz '2026-07-01 08:30+00' - interval '300 days' + (((g - 1) / ({T} * 10)) * interval '27 hours')"),
        'status': dist([('COMPLETED', 58), ('CONFIRMED', 14), ('PENDING_PAYMENT', 6), ('CANCELLED', 12), ('NO_SHOW', 5), ('IN_PROGRESS', 2), ('RESCHEDULED', 3)]),
        'deleted_at': SOFT_DELETE(2), 'slot_id': ('fkpct', 15), 'follow_up_set_by_id': ('null',),
        'total_amount': ('sql', '(50 + (g % 950))::numeric'),
    },
    'payments': {
        'status': dist([('PAID', 75), ('PENDING', 5), ('FAILED', 10), ('REFUNDED', 5), ('PARTIALLY_REFUNDED', 5)]),
        'settlement_status': dist([('SETTLED', 55), ('UNSETTLED', 35), ('IN_BATCH', 10)]),
        'amount': ('sql', '(20 + (g % 980))::numeric'),
        'paid_at': ('sql', TS_SPREAD.format(salt=3)),
        'idempotency_key': ('sql', "CASE WHEN g % 2 = 0 THEN 'idem-' || g END"),
        'gateway_payment_id': ('sql', "CASE WHEN g % 10 < 7 THEN 'gw-' || g END"),
        'appointmentId': ('fkpct', 85), 'invoiceId': ('fkpct', 60), 'card_type': ('null',),
        'amount_received': ('null',), 'change_due': ('null',),
    },
    'refunds': {'amount': ('sql', '1::numeric'), 'status': dist([('SUCCEEDED', 85), ('PENDING', 10), ('FAILED', 5)]),
                'idempotency_key': ('null',), 'gateway_refund_id': ('null',), 'invoice_effect': ('null',),
                'treasury_account_id': ('null',)},
    'transactions': {'type': dist([('charge', 75), ('webhook', 15), ('refund', 10)]),
                     'status': dist([('succeeded', 80), ('pending', 10), ('failed', 10)]), 'gateway_transaction_id': ('null',)},
    'invoices': {'invoice_number': ('sql', "'INV-' || g"), 'currency': ('sql', "'SAR'"),
                 'appointmentId': ('fkpct', 90), 'tax_profile_version_id': ('null',),
                 'source': dist([('VISIT', 80), ('MANUAL', 15), ('ONLINE_PAYMENT', 5)]),
                 'payment_status': dist([('PAID', 70), ('UNPAID', 20), ('PARTIALLY_PAID', 10)])},
    'scheduled_notifications': {
        'status': dist([('SENT', 70), ('SCHEDULED', 10), ('FAILED', 6), ('CANCELLED', 12), ('SEND_UNCERTAIN', 2)]),
        'scheduled_at': ('sql', TS_SPREAD.format(salt=5)), 'appointmentId': ('fkpct', 90),
        'provider_ref': ('sql', "CASE WHEN g % 10 < 7 THEN 'pr-' || g END"), 'source_ref': ('null',),
    },
    'notification_logs': {
        'scheduled_notification_id': ('sql', "CASE WHEN g % 10 < 8 THEN md5('scheduled_notifications:' || g)::uuid END"),
        'provider_ref': ('sql', "CASE WHEN g % 10 < 7 THEN 'nl-' || g END"), 'source_ref': ('null',),
        'status': dist([('SENT', 80), ('FAILED', 10), ('DELIVERED', 10)]),
    },
    'audit_logs': {
        'action': dist([('appointment.update', 30), ('appointment.create', 20), ('payment.create', 15), ('customer.update', 15),
                        ('login', 15), ('settings.update', 5)]),
        'entity_type': dist([('Appointment', 50), ('Payment', 15), ('Customer', 25), ('User', 10)]),
        'entity_label': ('sql', "'Patient record ' || (g % 50000) || ' visit note'"),
    },
    'ai_execution_metrics': {
        'channel': dist([('WEBSITE', 50), ('WHATSAPP', 35), ('DASHBOARD', 15)]),
        'model': dist([('luna', 70), ('terra', 30)]), 'feature': dist([('chat', 80), ('booking', 15), ('summary', 5)]),
        'processing_mode': dist([('STANDARD', 85), ('BATCH', 13), ('STANDARD+RESIDENCY', 2)]),
        'correlation_id': ('sql', "CASE WHEN g % 10 < 3 THEN md5('corr:' || g)::uuid::text END"),
        'ai_conversation_id': ('sql', f"md5('ai_conversations:' || ((((g - 1) % {T}) + 1) + {T} * (((g - 1) / {T}) % 300)))::uuid"),
    },
    'ai_conversations': {'channel': dist([('WEBSITE', 50), ('WHATSAPP', 35), ('DASHBOARD', 10), ('API', 5)]),
                         'conversation_id': ('null',), 'conversationId': ('null',), 'agentId': ('null',)},
    'clinical_encounters': {'appointmentId': ('fkpct', 100), 'occurred_at': ('sql', TS_SPREAD.format(salt=7))},
    'customer_reviews': {'rating': ('sql', '1 + (g % 5)'), 'status': dist([('PUBLISHED', 80), ('PENDING_CHECK', 15), ('HIDDEN', 5)]),
                         'doctor_rating': ('null',), 'patient_id': ('null',)},
    'support_tickets': {'ticket_number': ('sql', "'TCK-' || g"),
                        'status': dist([('open', 20), ('in_progress', 10), ('waiting_for_tenant', 5), ('resolved', 50), ('closed', 15)]),
                        'priority': dist([('low', 40), ('medium', 40), ('high', 15), ('urgent', 5)]),
                        'category': dist([('technical', 60), ('administrative', 30), ('other', 10)])},
    'staff_time_off': {'start_date': ('sql', "(date '2025-01-01' + ((g * 37) % 700))"),
                       'end_date': ('sql', "(date '2025-01-01' + ((g * 37) % 700) + (g % 5))")},
    'blocked_slots': {'start_time': ('sql', TS_SPREAD.format(salt=9)),
                      'end_time': ('sql', TS_SPREAD.format(salt=9) + " + interval '2 hours'"), 'staffId': ('fkpct', 40)},
    'holidays': {'date': ('sql', "(date '2025-01-01' + ((g * 13) % 700))")},
    'email_logs': {'idempotency_key': ('sql', "'email-' || g"), 'status': dist([('SENT', 85), ('QUEUED', 5), ('FAILED', 10)])},
    'email_suppressions': {'email': ('sql', "'bounce' || g || '@mail.test'")},
    'resource_purchases': {'idempotency_key': ('sql', "'rp-' || g"), 'status': dist([('completed', 85), ('payment_processing', 10), ('refunded', 5)])},
    'ai_batch_jobs': {'idempotency_key': ('sql', "'batch-' || g"), 'correlation_id': ('null',), 'source_id': ('null',)},
    'subscriptions': {'status': dist([('ACTIVE', 70), ('TRIAL', 20), ('PAST_DUE', 10)]),
                      'starts_at': ('sql', TS_SPREAD.format(salt=1)), 'ends_at': ('sql', TS_SPREAD.format(salt=1) + " + interval '365 days'")},
    'tenant_specialties': {},
    'conversations': {'ai_mode': ('sql', "'DEFAULT'")},
    'in_app_notifications': {'dedupe_key': ('null',), 'read_at': ('sql', "CASE WHEN g % 10 < 7 THEN " + TS_SPREAD.format(salt=13) + " END")},
    'appointment_reschedules': {'oldSlotId': ('null',), 'newSlotId': ('null',)},
}

def main():
    cat = json.load(open(sys.argv[1], encoding='utf-8'))
    cols = {}
    for c in cat['columns']:
        cols.setdefault(c['t'], []).append(c)
    enums = cat['enums'] or {}
    fks = {}
    for f in cat['fks']:
        fks.setdefault(f['t'], []).append(f)
    preseeded = {t for t, n in (cat['rows'] or {}).items() if n and t not in COUNTS}
    gen = set(COUNTS)

    def tenant_col(t):
        for f in fks.get(t, []):
            if f['rt'] == 'tenants' and len(f['cols']) == 1 and f['cols'][0] in ('tenantId', 'tenant_id'):
                return f['cols'][0]
        names = {c['c'] for c in cols.get(t, [])}
        return 'tenantId' if 'tenantId' in names else ('tenant_id' if 'tenant_id' in names else None)

    def parent_expr(child, col, parent, salt):
        n = COUNTS[parent]
        if parent == 'tenants':
            return f"md5('tenants:' || (((g - 1) % {T}) + 1))::uuid"
        if tenant_col(parent) and tenant_col(child):
            per = n // T
            return f"md5('{parent}:' || ((((g - 1) % {T}) + 1) + {T} * ((((g - 1) / {T}) + {salt}) % {per})))::uuid"
        return f"md5('{parent}:' || ((((g - 1) + {salt}) % {n}) + 1))::uuid"

    # Topological order on NOT NULL FKs among generated tables.
    order, seen = [], set()
    def visit(t, stack=()):
        if t in seen or t in stack:
            return
        for f in fks.get(t, []):
            if f['rt'] in gen and f['rt'] != t:
                visit(f['rt'], stack + (t,))
        seen.add(t); order.append(t)
    for t in sorted(gen):
        visit(t)
    pos = {t: i for i, t in enumerate(order)}

    out = ["\\set ON_ERROR_STOP on",
           "DO $$ BEGIN IF current_database() NOT LIKE 'ziyarati_perf%' THEN RAISE EXCEPTION 'refusing: synthetic data only goes into ziyarati_perf* databases, not %', current_database(); END IF; END $$;",
           "SET synchronous_commit = off;"]
    for t in order:
        n = COUNTS[t]
        ov = OVERRIDES.get(t, {})
        fk_by_col = {}
        for f in fks.get(t, []):
            if len(f['cols']) == 1:
                fk_by_col[f['cols'][0]] = f
        tc = tenant_col(t)
        names, exprs = [], []
        for c in cols[t]:
            name, nullable, default = c['c'], c['null'], c['def']
            o = ov.get(name)
            salt = H(t + name)
            expr = None
            if o and o[0] == 'null':
                continue
            if o and o[0] == 'sql':
                expr = o[1]
            elif o and o[0] == 'dist':
                cast = f"::{c['udt']}" if c['type'] == 'USER-DEFINED' else ''
                if cast:
                    bad = [l for l, _ in o[2] if l not in enums.get(c['udt'], [])]
                    if bad:
                        raise SystemExit(f"{t}.{name}: labels {bad} not in enum {c['udt']} = {enums.get(c['udt'])}")
                expr = o[1](salt, cast)
            elif name == 'id' and c['udt'] == 'uuid':
                expr = f"md5('{t}:' || g)::uuid"
            elif name in fk_by_col:
                f = fk_by_col[name]
                rt = f['rt']
                if rt in gen and (pos.get(rt, -1) < pos[t] or rt == 'tenants'):
                    pe = parent_expr(t, name, rt, 0 if name == tc or rt == 'tenants' else salt % 7)
                    pct = o[1] if o and o[0] == 'fkpct' else (100 if not nullable else 70)
                    expr = pe if pct >= 100 else f"CASE WHEN (abs(hashtext(g::text || '#{salt}')) % 100) < {pct} THEN {pe} END"
                elif rt in preseeded and not nullable:
                    # Distinct pre-seeded parent per tenant: k-th row of a tenant takes offset k.
                    expr = f"(SELECT id FROM \"{rt}\" ORDER BY id OFFSET ((((g - 1) / {T}) + ((g - 1) % {T})) % (SELECT count(*) FROM \"{rt}\")) LIMIT 1)"
                elif not nullable:
                    raise SystemExit(f'{t}.{name}: NOT NULL FK to {rt}, which is not generated')
                else:
                    continue
            elif name == tc:
                expr = f"md5('tenants:' || (((g - 1) % {T}) + 1))::uuid"
            elif name in ('created_at', 'createdAt') and c['type'].startswith('timestamp'):
                expr = TS_SPREAD.format(salt=salt)
            elif default is not None or nullable:
                continue
            else:
                ty, udt, ln = c['type'], c['udt'], c['len']
                if ty == 'USER-DEFINED' and udt in enums:
                    labels = enums[udt]
                    expr = f"(ARRAY[{','.join(repr(x) for x in labels)}]::{udt}[])[1 + ((g::bigint * 7919 + {salt}) % {len(labels)})]"
                elif ty in ('character varying', 'text', 'character'):
                    v = f"'{name}-' || g"
                    expr = f"left({v}, {ln})" if ln else v
                elif ty in ('integer', 'smallint', 'bigint'):
                    expr = f"(1 + (g % 97))"
                elif ty in ('numeric', 'double precision', 'real'):
                    expr = f"(1 + (g % 997))::numeric"
                elif ty == 'boolean':
                    expr = 'false'
                elif ty.startswith('timestamp'):
                    expr = TS_SPREAD.format(salt=salt)
                elif ty == 'date':
                    expr = f"(date '2025-01-01' + (g % 700))"
                elif ty in ('jsonb', 'json'):
                    expr = "'{}'::jsonb" if ty == 'jsonb' else "'{}'::json"
                elif ty == 'uuid':
                    expr = f"md5('{t}.{name}:' || g)::uuid"
                elif ty == 'ARRAY':
                    expr = "'{}'"
                else:
                    raise SystemExit(f'{t}.{name}: unsupported NOT NULL type {ty}/{udt}')
            names.append(f'"{name}"')
            exprs.append(expr)
        out.append(f"\\echo loading {t} ({n})")
        out.append(f"INSERT INTO \"{t}\" ({', '.join(names)})\nSELECT {', '.join(exprs)}\nFROM generate_series(1, {n}) AS g;")
    out.append("ANALYZE;")
    print('\n'.join(out))


if __name__ == '__main__':
    main()
