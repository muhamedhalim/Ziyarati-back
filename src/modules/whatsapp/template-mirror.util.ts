import { WhatsappTemplate } from '../../entities/WhatsApp/WhatsappTemplate';
import type { MetaTemplate } from './meta/meta-graph.client';
import {
  mapMetaTemplateStatus,
  normalizeRejectionReason,
} from './template-status.util';

/**
 * `components` is a jsonb column typed as an object, but Meta sends an array.
 * Wrap it so the stored shape stays stable and readable rather than depending
 * on how the driver serializes a bare array. The template's parameter format
 * rides along inside the same envelope (no schema change) because the send
 * path needs it: a NAMED template is filled by parameter name, a POSITIONAL one
 * by position.
 */
export function normalizeComponents(
  components: unknown,
  parameterFormat?: string,
): Record<string, unknown> | undefined {
  if (components === null || components === undefined) return undefined;
  const envelope: Record<string, unknown> = Array.isArray(components)
    ? { components }
    : { ...(components as Record<string, unknown>) };
  if (parameterFormat)
    envelope.parameter_format = parameterFormat.toUpperCase();
  return envelope;
}

/**
 * Writes what Meta said about a template onto a mirror row.
 *
 * The ONE place a Meta template becomes a row, shared by the pull sync and the
 * single-template refresh so the two cannot disagree about what a status or a
 * rejection reason looks like. Meta always wins: this overwrites, never merges.
 *
 * `null` (not `undefined`) is assigned to cleared columns because TypeORM's
 * `save` treats `undefined` as "leave unchanged" — an approved template would
 * otherwise keep the rejection reason of its earlier life.
 */
export function applyRemoteTemplate(
  row: WhatsappTemplate,
  remote: MetaTemplate,
  at: Date,
  onUnknownStatus?: (status: string | undefined) => void,
): void {
  row.provider_template_id = remote.id;
  row.name = remote.name;
  row.language = remote.language;
  row.category = remote.category ?? row.category;
  row.components =
    normalizeComponents(remote.components, remote.parameterFormat) ??
    row.components;
  row.status = mapMetaTemplateStatus(remote.status, onUnknownStatus);
  row.rejected_reason = (normalizeRejectionReason(remote.rejectedReason) ??
    null) as unknown as string | undefined;
  applyRemoteMetaState(row, remote);
  stampMetaClocks(row, at);
}

/**
 * Marks a row as reflecting Meta's FULL word as of `at` (a pull, a refresh, a
 * submit answer): `last_synced_at` and every per-kind webhook ordering clock,
 * so no webhook older than `at` — of any kind — can overwrite it. `null`
 * clears them (a local draft Meta has never seen).
 */
export function stampMetaClocks(row: WhatsappTemplate, at: Date | null): void {
  row.last_synced_at = at as unknown as Date | undefined;
  row.status_event_at = at;
  row.category_event_at = at;
  row.components_event_at = at;
}

/**
 * Meta's own words about a template next to the mapped status: its raw status,
 * quality rating and (announced) recategorisation. A field Meta did not return
 * (an older field list after a code-100 step-down) leaves the column as it is,
 * so a read that could not ask for the rating never erases a known one.
 */
export function applyRemoteMetaState(
  row: WhatsappTemplate,
  remote: MetaTemplate,
): void {
  if (remote.status) {
    const raw = remote.status.toUpperCase().slice(0, 30);
    // The explanation belonged to the previous Meta state.
    if (row.meta_status !== raw) row.meta_status_detail = null;
    row.meta_status = raw;
  }
  const score = remote.qualityScore?.score;
  if (score) {
    row.quality_score = score.toUpperCase().slice(0, 20);
    row.quality_score_at =
      typeof remote.qualityScore?.date === 'number'
        ? new Date(remote.qualityScore.date * 1000)
        : (row.quality_score_at ?? null);
  }
  if (remote.previousCategory !== undefined) {
    row.previous_category = remote.previousCategory || null;
  }
  if (remote.correctCategory !== undefined) {
    const announced =
      remote.correctCategory &&
      remote.correctCategory.toUpperCase() !==
        (remote.category ?? '').toUpperCase()
        ? remote.correctCategory.toUpperCase()
        : null;
    row.pending_category = announced;
    if (!announced) row.pending_category_at = null;
  }
}
