-- Settings audit 2026-12-11 (T-01) — READ-ONLY impact report for the unified
-- branch-hours rule (`src/modules/scheduling/branch-hours.ts`).
--
-- The rule: once a branch has ANY working_hours row, only its listed windows
-- are open — an unlisted weekday or an `is_closed` day is CLOSED — and branch
-- hours bound EVERY booking, including a doctor with no schedule of their own.
-- Before, booking treated an unlisted weekday as "no constraint" and never
-- bounded a doctor without a schedule.
--
-- Nothing is changed by this script. Existing appointments are never touched by
-- the rule either: it only decides NEW bookings and reschedules. The sections
-- below show which clinics would feel it, so they can fix their hours first.
--
-- Usage:   psql "$DATABASE_URL" -f scripts/check-working-hours-impact.sql
BEGIN READ ONLY;

\echo '== 1. Branches WITH hours whose week has unlisted (now closed) days =='
SELECT t.name AS clinic, b.name AS branch, b.timezone,
       array_agg(DISTINCT wh.day_of_week ORDER BY wh.day_of_week)
         FILTER (WHERE NOT wh.is_closed) AS open_days,
       array_agg(DISTINCT wh.day_of_week ORDER BY wh.day_of_week)
         FILTER (WHERE wh.is_closed) AS closed_rows_days
  FROM branches b
  JOIN tenants t ON t.id = b."tenantId"
  JOIN working_hours wh ON wh."branchId" = b.id
 WHERE b.is_active AND b.deleted_at IS NULL AND t.deleted_at IS NULL
 GROUP BY t.name, b.name, b.timezone
HAVING count(DISTINCT wh.day_of_week) FILTER (WHERE NOT wh.is_closed) < 7
 ORDER BY t.name, b.name;

\echo '== 2. Staff schedules on days their branch is now CLOSED (those shifts stop being bookable) =='
SELECT t.name AS clinic, b.name AS branch, ss.day_of_week,
       count(*) AS schedule_rows
  FROM staff_schedules ss
  JOIN branches b ON b.id = ss."branchId"
  JOIN tenants t ON t.id = b."tenantId"
 WHERE ss.is_active
   AND EXISTS (SELECT 1 FROM working_hours w WHERE w."branchId" = b.id)
   AND (
     NOT EXISTS (SELECT 1 FROM working_hours w
                  WHERE w."branchId" = b.id AND w.day_of_week = ss.day_of_week
                    AND NOT w.is_closed)
     OR EXISTS (SELECT 1 FROM working_hours w
                 WHERE w."branchId" = b.id AND w.day_of_week = ss.day_of_week
                   AND w.is_closed)
   )
 GROUP BY t.name, b.name, ss.day_of_week
 ORDER BY t.name, b.name, ss.day_of_week;

\echo '== 3. Future appointments that the new rule would NOT have accepted (kept as they are) =='
WITH appt AS (
  SELECT a.id, a."tenantId", a."branchId", a.start_at, a.end_at,
         (a.start_at AT TIME ZONE COALESCE(b.timezone, 'Asia/Riyadh')) AS local_start,
         (a.end_at   AT TIME ZONE COALESCE(b.timezone, 'Asia/Riyadh')) AS local_end
    FROM appointments a
    JOIN branches b ON b.id = a."branchId"
   WHERE a.deleted_at IS NULL
     AND a.start_at > now()
     AND a.status::text IN ('PENDING_PAYMENT','CONFIRMED','IN_PROGRESS','RESCHEDULED')
     AND EXISTS (SELECT 1 FROM working_hours w WHERE w."branchId" = a."branchId")
)
SELECT t.name AS clinic, b.name AS branch, count(*) AS appointments_outside_hours,
       min(appt.start_at) AS first_start, max(appt.start_at) AS last_start
  FROM appt
  JOIN tenants t ON t.id = appt."tenantId"
  JOIN branches b ON b.id = appt."branchId"
 WHERE NOT EXISTS (
         SELECT 1 FROM working_hours w
          WHERE w."branchId" = appt."branchId"
            AND NOT w.is_closed
            AND w.day_of_week = extract(dow FROM appt.local_start)::int
            AND appt.local_start::time >= w.start_time
            AND appt.local_end::time <= w.end_time
            AND appt.local_end::date = appt.local_start::date
       )
    OR EXISTS (
         SELECT 1 FROM working_hours w
          WHERE w."branchId" = appt."branchId" AND w.is_closed
            AND w.day_of_week = extract(dow FROM appt.local_start)::int
       )
 GROUP BY t.name, b.name
 ORDER BY appointments_outside_hours DESC, t.name;

\echo '== 4. Branches with NO hours at all (rule does not apply; AI schedule is not applicable) =='
SELECT t.name AS clinic, b.name AS branch
  FROM branches b
  JOIN tenants t ON t.id = b."tenantId"
 WHERE b.is_active AND b.deleted_at IS NULL AND t.deleted_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM working_hours w WHERE w."branchId" = b.id)
 ORDER BY t.name, b.name;

ROLLBACK;
