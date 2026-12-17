-- Doctor shifts: one source of truth (2026-12-17) — READ-ONLY data audit.
--
-- The dashboard, Ziyara Booking and the assistants now show the same shifts
-- (`src/modules/scheduling/staff-shifts.ts`). This lists the DATA that can
-- still surprise a clinic, so it can be corrected on the dashboard.
-- Nothing is changed by this script.
--
-- Usage:   psql "$DATABASE_URL" -f scripts/check-doctor-shift-consistency.sql
BEGIN READ ONLY;

\echo '== 1. Active shifts of one person that overlap on a weekday (shown as one merged shift) =='
SELECT t.name AS clinic, a."staffId" AS staff_id, a.day_of_week,
       a.id AS shift_a, a.start_time AS a_start, a.end_time AS a_end,
       b.id AS shift_b, b.start_time AS b_start, b.end_time AS b_end,
       a."branchId" IS DISTINCT FROM b."branchId" AS different_branches
  FROM staff_schedules a
  JOIN staff_schedules b
    ON b."staffId" = a."staffId" AND b.day_of_week = a.day_of_week AND b.id > a.id
   AND a.start_time < b.end_time AND b.start_time < a.end_time
  JOIN tenants t ON t.id = a."tenantId"
 WHERE a.is_active AND b.is_active
 ORDER BY t.name, a."staffId", a.day_of_week;

\echo '== 2. Active shifts at a branch the person is no longer assigned to (still bookable online) =='
SELECT t.name AS clinic, br.name AS branch, ss."staffId" AS staff_id,
       ss.id AS shift_id, ss.day_of_week, ss.start_time, ss.end_time
  FROM staff_schedules ss
  JOIN staff_profiles sp ON sp.id = ss."staffId" AND sp.deleted_at IS NULL
  JOIN branches br ON br.id = ss."branchId"
  JOIN tenants t ON t.id = ss."tenantId"
 WHERE ss.is_active
   AND EXISTS (SELECT 1 FROM branch_users bu WHERE bu."userId" = sp.user_id)
   AND NOT EXISTS (SELECT 1 FROM branch_users bu
                    WHERE bu."userId" = sp.user_id AND bu."branchId" = ss."branchId")
 ORDER BY t.name, br.name, ss."staffId", ss.day_of_week;

\echo '== 3. One shift interrupted by the branch closing in between (one shift, two windows) =='
SELECT t.name AS clinic, br.name AS branch, ss."staffId" AS staff_id, ss.day_of_week,
       ss.start_time AS shift_start, ss.end_time AS shift_end,
       string_agg(wh.start_time || '-' || wh.end_time, ', ' ORDER BY wh.start_time) AS branch_hours
  FROM staff_schedules ss
  JOIN branches br ON br.id = ss."branchId"
  JOIN tenants t ON t.id = ss."tenantId"
  JOIN working_hours wh ON wh."branchId" = ss."branchId" AND wh.day_of_week = ss.day_of_week
   AND NOT wh.is_closed AND wh.start_time < ss.end_time AND ss.start_time < wh.end_time
 WHERE ss.is_active
 GROUP BY t.name, br.name, ss.id
HAVING count(*) > 1
 ORDER BY t.name, br.name, ss.day_of_week;

\echo '== 4. Upcoming one-off openings (calendar_slots): bookable beside the weekly shifts =='
SELECT t.name AS clinic, br.name AS branch, cs."staffId" AS staff_id,
       cs.start_time AT TIME ZONE 'Asia/Riyadh' AS starts_riyadh,
       cs.end_time   AT TIME ZONE 'Asia/Riyadh' AS ends_riyadh,
       count(*) AS copies
  FROM calendar_slots cs
  JOIN branches br ON br.id = cs."branchId"
  JOIN tenants t ON t.id = cs."tenantId"
 WHERE cs.is_available AND cs.end_time > now()
 GROUP BY t.name, br.name, cs."staffId", cs.start_time, cs.end_time
 ORDER BY t.name, br.name, cs.start_time;

\echo '== 5. Repeated or overlapping opening hours of a branch on one weekday =='
SELECT t.name AS clinic, br.name AS branch, a.day_of_week, a.is_closed,
       a.start_time AS a_start, a.end_time AS a_end,
       b.start_time AS b_start, b.end_time AS b_end
  FROM working_hours a
  JOIN working_hours b
    ON b."branchId" = a."branchId" AND b.day_of_week = a.day_of_week AND b.id > a.id
   AND a.is_closed = b.is_closed
   AND (a.is_closed OR (a.start_time < b.end_time AND b.start_time < a.end_time))
  JOIN branches br ON br.id = a."branchId"
  JOIN tenants t ON t.id = a."tenantId"
 ORDER BY t.name, br.name, a.day_of_week;

\echo '== 6. Active branches not on Asia/Riyadh (Booking shows Saudi time, so their hours look shifted) =='
SELECT t.name AS clinic, br.name AS branch, br.timezone
  FROM branches br
  JOIN tenants t ON t.id = br."tenantId"
 WHERE br.is_active AND br.deleted_at IS NULL AND t.deleted_at IS NULL
   AND br.timezone IS DISTINCT FROM 'Asia/Riyadh'
 ORDER BY t.name, br.name;

ROLLBACK;
