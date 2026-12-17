import type { INestApplicationContext } from '@nestjs/common';

import { ConversationSessionService } from '../../src/modules/ai-orchestrator/conversation-session.service';
import {
  extractPatientIdentity,
  sealPatientIdentity,
} from '../../src/modules/public-booking/booking-patient-identity';

/** A valid-format ID number that no other test uses (1… = National ID, 2… = Iqama). */
export const newIdNumber = (firstDigit: 1 | 2 = 1): string =>
  `${firstDigit}${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

/**
 * The patient typed their ID in the chat. For suites that call the tools
 * directly: the real capture (`AiExecutionService.beginTurn`) is on the message
 * path they skip, so this leaves the session exactly as it would.
 */
export async function giveIdentity(
  app: INestApplicationContext,
  tenantId: string,
  aiConversationId: string,
  number: string = newIdNumber(),
): Promise<string> {
  const { identity } = extractPatientIdentity(number);
  await app
    .get(ConversationSessionService)
    .patch(tenantId, aiConversationId, {
      patientIdentity: sealPatientIdentity(identity!),
    });
  return number;
}
