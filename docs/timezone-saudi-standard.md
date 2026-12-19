# Saudi time (Asia/Riyadh) — the platform's single business clock

Status: implemented 2026-12-09 and committed (`aafd435e`). Production deployment and the review rows of migration `1730191500000` on production data were not verified on 2026-12-19. Decision record: [TECHNICAL_DECISIONS.md TD-07](TECHNICAL_DECISIONS.md#td-07-asiariyadh-is-the-single-business-clock).

## Rule

| Concern | Rule |
|---|---|
| Storage | Appointment instants are `timestamptz` (UTC internally). This is a storage format only. |
| Business zone | `PLATFORM_TIME_ZONE = 'Asia/Riyadh'` in `src/common/time/timezone.util.ts` (the old path `src/modules/scheduling/timezone.util.ts` is a deprecated re-export). Every wall-clock decision (working hours, "today", slot grids, confirmations, reminders) names this zone explicitly. |
| Input | `Z`/offset ISO = exact instant, parsed as-is. Zone-less `YYYY-MM-DDTHH:mm` = Saudi wall clock (`parseInstantInZone`). An already-converted instant is never converted again. |
| Output to people | `describeInstant()` (backend), `app/lib/time.ts` (marketplace), `app/lib/timezone.ts` (dashboard). People never see "UTC" or an IANA id; the label is "Saudi time (GMT+3)". |
| Clinic / branch zone | Only `Asia/Riyadh` can be written (`@IsPlatformTimeZone()` on the DTOs, the clinic Excel import, `BranchService.create`). |
| Process clock | `src/common/process-timezone.ts` pins `TZ=UTC` in `main.ts` / `worker.ts` (matches the Dockerfile), so a host zone cannot leak into pg `date` parsing, logs or cron. |
| Frontends | Never use the device zone for appointment times or "today". |

## Migration `1730191500000-PlatformTimeZoneNormalize`

- Rewrites only the zone **labels**: `branches.timezone`, `tenants.default_timezone` and non-NULL `appointments.booked_timezone` → `Asia/Riyadh`.
- Touches **no** `start_at` / `end_at` value.
- Writes every previous value to `timezone_normalization_audit` first. `down()` restores those values exactly. This was verified on a disposable database.
- Rows with `column_name = 'REVIEW_branch_zone'` list the appointments whose branch was **not** on Saudi time. The migration does not change them; they need a person to decide.

### Why the review list exists

If an appointment was booked on a `UTC` branch from a zone-less input (for example, a receptionist typed 12:56), it was stored as 12:56 **UTC**, which is 15:56 Saudi time. The row cannot tell us whether 15:56 Saudi was intended, so its instant is left as stored. After the migration it is *shown* as 3:56 PM.

### Before running it against any non-test database

Run this query first and review the output:

```sql
-- Appointments on branches that are not on Saudi time (what the migration will list).
SELECT a.id, a.status, a.source, b.timezone AS branch_zone, a.booked_timezone,
       a.start_at,
       to_char(a.start_at AT TIME ZONE b.timezone,     'YYYY-MM-DD HH24:MI') AS shown_before,
       to_char(a.start_at AT TIME ZONE 'Asia/Riyadh',  'YYYY-MM-DD HH24:MI') AS shown_after
  FROM appointments a JOIN branches b ON b.id = a."branchId"
 WHERE b.timezone IS DISTINCT FROM 'Asia/Riyadh'
    OR (a.booked_timezone IS NOT NULL AND a.booked_timezone <> 'Asia/Riyadh')
 ORDER BY a.start_at;
```

Upcoming rows (`start_at > now()`, not cancelled) on such branches are the ones that matter for patients. Correct them one by one, for example by rescheduling after confirming with the clinic. Never correct them with a bulk `- interval '3 hours'`.

The dev database, read-only on 2026-12-09, had 5 `UTC` branches and 35 `UTC` clinics, but **no appointments** on `UTC` branches. It also had 15 appointments with a NULL `booked_timezone`, all on Riyadh branches. Those already render in Saudi time, so they need no change.
