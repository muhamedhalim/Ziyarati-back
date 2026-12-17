import type { DataSource } from 'typeorm';

/**
 * The number this WhatsApp chat comes from, in E.164: the `wa_id` Meta delivered
 * the messages with, as stored on the contact. Never read from the chat text.
 */
export async function whatsappChatPhone(
  dataSource: DataSource,
  tenantId: string,
  aiConversationId: string,
): Promise<string | undefined> {
  const rows: { wa_id?: string | null }[] = await dataSource.query(
    `SELECT wa_id FROM whatsapp_contacts WHERE "tenantId" = $1 AND ai_conversation_id = $2 LIMIT 1`,
    [tenantId, aiConversationId],
  );
  const waId = rows[0]?.wa_id?.replace(/\D/g, '');
  return waId ? `+${waId}` : undefined;
}

/**
 * Moves a WhatsApp chat from the record its first message created to the
 * patient's real one: the contact (so the next message is already theirs) and
 * the inbox thread. Compare-and-set on the old record, so a concurrent change by
 * staff wins. Nothing else of the old record is touched.
 */
export async function moveWhatsappChat(
  dataSource: DataSource,
  tenantId: string,
  aiConversationId: string,
  fromCustomerId: string,
  toCustomerId: string,
): Promise<void> {
  const params = [tenantId, aiConversationId, fromCustomerId, toCustomerId];
  await dataSource.transaction(async (m) => {
    await m.query(
      `UPDATE whatsapp_contacts SET "customerId" = $4
        WHERE "tenantId" = $1 AND ai_conversation_id = $2 AND "customerId" = $3`,
      params,
    );
    await m.query(
      `UPDATE conversations SET "customerId" = $4
        WHERE "tenantId" = $1 AND "customerId" = $3
          AND id = (SELECT "conversationId" FROM ai_conversations WHERE id = $2 AND "tenantId" = $1)`,
      params,
    );
  });
}
