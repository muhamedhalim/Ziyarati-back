import { AI_CHANNEL } from '../../ai-orchestrator/ai-channel.constants';
import type { AiToolDefinition } from '../providers/ai-provider.interface';
import {
  AI_ADMIN_TOOL_PERMISSION,
  AI_ADMIN_TOOLS,
  AiAdminToolName,
} from './ai-admin-tools.constants';
import {
  AI_PUBLIC_BOOKING_TOOLS,
  PUBLIC_DISCOVERY_TOOL_NAMES,
} from './ai-public-booking-tools.constants';
import {
  AI_TOOL_PERMISSION,
  AI_TOOLS,
  CROSS_CLINIC_TOOL_NAMES,
  STAFF_LIST_TOOL_PERMISSION,
  WHATSAPP_CHANNEL_TOOL_NAMES,
  WHATSAPP_ONLY_TOOL_NAMES,
} from './ai-tools.constants';
import { AI_WHATSAPP_BOOKING_TOOLS } from './ai-whatsapp-booking-tools.constants';

/**
 * Who the model is talking to on a turn. The tool set and the platform
 * default prompt are both decided from this one value, so they cannot
 * describe different surfaces (audit P-04).
 *
 *  - PUBLIC_GUEST:     an anonymous visitor on the public site or widget.
 *  - WHATSAPP_PATIENT: a patient on the clinic's own WhatsApp number (the
 *                      clinic's bot actor is authenticated, never a guest).
 *  - CLINIC_STAFF:     any other authenticated principal (the dashboard).
 */
export const AI_TOOL_SURFACE = {
  PUBLIC_GUEST: 'PUBLIC_GUEST',
  WHATSAPP_PATIENT: 'WHATSAPP_PATIENT',
  CLINIC_STAFF: 'CLINIC_STAFF',
} as const;
export type AiToolSurface =
  (typeof AI_TOOL_SURFACE)[keyof typeof AI_TOOL_SURFACE];

/**
 * The guest check comes first on purpose: a guest is a guest on any channel.
 * WhatsApp comes before staff because the WhatsApp bot actor is authenticated
 * and would otherwise be treated as staff.
 */
export function toolSurfaceFor(
  principal: { guest?: boolean } | null | undefined,
  channel: string,
): AiToolSurface {
  if (principal?.guest) return AI_TOOL_SURFACE.PUBLIC_GUEST;
  if (channel === AI_CHANNEL.WHATSAPP) return AI_TOOL_SURFACE.WHATSAPP_PATIENT;
  return AI_TOOL_SURFACE.CLINIC_STAFF;
}

/**
 * The tools a turn offers the model. Never spend prompt tokens advertising a
 * tool the actor may not run: the dispatcher remains the enforcement point
 * (it refuses any tool this list did not offer); this is the advertisement.
 *
 * Adding a tool: give it a definition in its constants file and say here
 * which surface lists it, via the name lists those files already export.
 */
export function toolsForSurface(
  surface: AiToolSurface,
  permissionSlugs: Iterable<string>,
): AiToolDefinition[] {
  switch (surface) {
    // F-7: an ANONYMOUS visitor gets the public booking toolset, and only
    // that. Offering `book_appointment` / `reschedule_appointment` /
    // `cancel_appointment` (each "Forbidden" at dispatch) wasted prompt budget
    // and invited the model to promise a booking it could not perform.
    case AI_TOOL_SURFACE.PUBLIC_GUEST:
      return [
        ...AI_TOOLS.filter((t) => PUBLIC_DISCOVERY_TOOL_NAMES.includes(t.name)),
        ...AI_PUBLIC_BOOKING_TOOLS,
      ];

    // A patient messaging Clinic A's own WhatsApp number must never be able to
    // have the model surface Clinic B: the cross-clinic discovery tools carry
    // no permission, so a permission filter alone would let them through. See
    // WHATSAPP_CHANNEL_TOOL_NAMES for why this is own-clinic discovery plus the
    // booking steps (listed first: they are how a WhatsApp patient books).
    case AI_TOOL_SURFACE.WHATSAPP_PATIENT:
      return [
        ...AI_WHATSAPP_BOOKING_TOOLS,
        ...AI_TOOLS.filter((t) => WHATSAPP_CHANNEL_TOOL_NAMES.includes(t.name)),
      ];

    // Authenticated principals: the own-clinic and booking tools, each only
    // when the actor could run it. Never the cross-clinic discovery tools: a
    // staff turn reads its own clinic and no other.
    case AI_TOOL_SURFACE.CLINIC_STAFF: {
      const permissions = new Set(permissionSlugs);
      const booking = AI_TOOLS.filter((tool) => {
        if (CROSS_CLINIC_TOOL_NAMES.includes(tool.name)) return false;
        if (WHATSAPP_ONLY_TOOL_NAMES.includes(tool.name)) return false;
        const required =
          AI_TOOL_PERMISSION[tool.name] ??
          STAFF_LIST_TOOL_PERMISSION[tool.name];
        return required ? permissions.has(required) : true;
      });
      const admin = AI_ADMIN_TOOLS.filter((tool) => {
        const required = AI_ADMIN_TOOL_PERMISSION[tool.name as AiAdminToolName];
        return required ? permissions.has(required) : false;
      });
      return [...booking, ...admin];
    }
  }
}
