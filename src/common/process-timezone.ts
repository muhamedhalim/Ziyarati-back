/**
 * The PROCESS clock is UTC on every host — production (Dockerfile `TZ=UTC`),
 * a developer laptop in Riyadh, a CI runner in Virginia.
 *
 * Business time never comes from here: every wall-clock decision names its zone
 * explicitly through `modules/scheduling/timezone.util` (Asia/Riyadh). What this
 * pins is the residue a host zone would otherwise leak into — node-postgres
 * parsing a `date` column as LOCAL midnight (then `toISOString()` names the day
 * before on a UTC+3 host), log timestamps and cron evaluation. Setting
 * `process.env.TZ` at runtime takes effect immediately in Node, so this module
 * must be imported before anything constructs a Date from the database.
 *
 * Imports nothing, so it can sit above the tracing import without loading
 * http/pg/ioredis early.
 */
export const PROCESS_TIME_ZONE = 'UTC';
process.env.TZ = PROCESS_TIME_ZONE;
