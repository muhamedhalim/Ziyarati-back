import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Hands back to the assistant every conversation a finished handover left
 * stuck with a person.
 *
 * WHY. "Mark Resolved" and "Close" ended the handover REQUEST but never reset
 * the two flags the WhatsApp AI actually reads — `conversations.owner_type =
 * 'HUMAN'` and `ai_conversations.status = 'HANDED_OVER'` (see
 * `HandoverRequestService.restoreAiOwnership`, which now resets them). With no
 * open request left, "Return to AI" could not be used either, so the assistant
 * stayed silent on every later patient message for good: each one was logged as
 * `WHATSAPP_AI_DECISION decision=SKIP reason=HUMAN_TAKEOVER` and nobody was
 * assigned to answer it. This repairs the rows already in that state.
 *
 * WHAT IT TOUCHES — only a conversation whose MOST RECENT handover request is
 * RESOLVED (so no request is open and nobody is working it):
 *  - `conversations.owner_type` HUMAN → AI (and `released_at` if never set);
 *  - the AI session linked to it, HANDED_OVER → ACTIVE, when that session
 *    belongs to the SAME clinic (a web guest's session lives in the discovery
 *    tenant and is deliberately left alone: re-linking it is not a flag flip).
 * Never touched: a conversation with an open request (PENDING / ASSIGNED /
 * ACCEPTED), one whose latest request was REJECTED, one a clinic paused on
 * purpose (`ai_mode = DISABLED` and `ai_paused_until` are different columns,
 * not read here), and anything with no handover history at all.
 *
 * Idempotent: a repaired row no longer matches. Tenant-neutral by construction —
 * the rule is the same for every clinic. `down()` changes nothing: restoring the
 * stuck state would only re-silence the assistant.
 */
export class ReleaseResolvedHandoversToAi1730151000000 implements MigrationInterface {
  name = 'ReleaseResolvedHandoversToAi1730151000000';

  public async up(q: QueryRunner): Promise<void> {
    // The AI session first: its condition reads only handover history, not the
    // conversation's owner flag, so the order between the two is immaterial.
    await q.query(`
      UPDATE "ai_conversations" a
      SET "status" = 'ACTIVE'
      FROM "conversations" c
      WHERE a."conversationId" = c."id"
        AND a."tenantId" = c."tenantId"
        AND a."status" = 'HANDED_OVER'
        AND (
          SELECT h."status" FROM "handover_requests" h
          WHERE h."conversationId" = c."id"
          ORDER BY h."created_at" DESC
          LIMIT 1
        ) = 'RESOLVED'
    `);

    await q.query(`
      UPDATE "conversations" c
      SET "owner_type" = 'AI',
          "released_at" = COALESCE(c."released_at", now())
      WHERE c."owner_type" = 'HUMAN'
        AND (
          SELECT h."status" FROM "handover_requests" h
          WHERE h."conversationId" = c."id"
          ORDER BY h."created_at" DESC
          LIMIT 1
        ) = 'RESOLVED'
    `);
  }

  public async down(): Promise<void> {
    // Deliberately empty — see docblock.
  }
}
