import { randomUUID } from 'node:crypto';

import {
  ContractEnvironment,
  NPHIES_EVENTS,
  NPHIES_IDENTIFIER_SYSTEMS,
  NPHIES_PAYMENT_NOTICE,
  usable,
} from '../nphies-contract.v2_7';
import {
  SerializationError,
  dateTimeWithZone,
  identifier,
  money,
} from '../serialization';
import {
  BuiltMessage,
  FhirResource,
  buildMessageBundle,
} from './message-bundle.builder';
import { buildOrganization } from './referenced-resources.builder';

/**
 * Structural PaymentNotice builder (spec 020, task T162; V2.7 §7.8, §9.21; R-22; TXN-CHK032).
 *
 * The notice tells NPHIES that the payment advice "has been received and payment processed". It is built ONLY for a
 * reconciliation whose bank receipt was confirmed with the exact payment amount. After a bank difference the amount, the
 * status code and the link fields are not answered (OQ-PLN-05, OQ-PLN-03, MISS-02): the builder then asks the registry for
 * a constant that has NO value, so it is refused in every environment (T163 completes this when the answer arrives).
 *
 * Only core FHIR R4 elements are used: `identifier`, `status`, `created`, `payment` (by the payer's payment identifier,
 * never an internal id), `paymentDate`, `recipient`, `amount`. The payment status code is not emitted. Pure: no I/O.
 */

export interface PaymentNoticeInput {
  environment: ContractEnvironment;
  senderLicence: string;
  payerLicence: string;
  sourceEndpoint: string;
  destinationEndpoint: string;
  /** The notice's own business identifier. */
  identifier: { system: string; value: string };
  /** The identifier the payer gave the payment advice (`PaymentReconciliation.paymentIdentifier`). */
  paymentIdentifier: { system: string; value: string };
  /** `YYYY-MM-DD`. */
  paymentDate: string;
  amount: number;
  currency: string;
  /** True when the bank receipt differed from the advice. The builder then refuses (OQ-PLN-05). */
  receiptDifference?: boolean;
  ids?: {
    bundleId?: string;
    messageHeaderId?: string;
    noticeId?: string;
    providerId?: string;
    insurerId?: string;
  };
  timestamp?: Date;
}

const urn = (id: string): string => `urn:uuid:${id}`;

export function buildPaymentNotice(input: PaymentNoticeInput): BuiltMessage {
  if (input.receiptDifference) {
    // No value exists for this constant: this always throws ContractUnavailableError.
    usable(
      NPHIES_PAYMENT_NOTICE.NOTICE_AFTER_BANK_DIFFERENCE,
      input.environment,
    );
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paymentDate)) {
    throw new SerializationError(
      'PaymentNotice.paymentDate',
      'a date is required',
    );
  }
  const ids = {
    noticeId: input.ids?.noticeId ?? randomUUID(),
    providerId: input.ids?.providerId ?? randomUUID(),
    insurerId: input.ids?.insurerId ?? randomUUID(),
  };
  const timestamp = input.timestamp ?? new Date();
  const providerSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PROVIDER_LICENSE,
    input.environment,
  );
  const payerSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PAYER_LICENSE,
    input.environment,
  );
  const provider = buildOrganization({
    id: ids.providerId,
    identifiers: [identifier(providerSystem, input.senderLicence)],
  });
  const insurer = buildOrganization({
    id: ids.insurerId,
    identifiers: [identifier(payerSystem, input.payerLicence)],
  });
  const notice: FhirResource = {
    resourceType: 'PaymentNotice',
    id: ids.noticeId,
    identifier: [identifier(input.identifier.system, input.identifier.value)],
    status: 'active',
    created: dateTimeWithZone(timestamp.toISOString()),
    provider: { reference: urn(ids.providerId) },
    payment: {
      identifier: identifier(
        input.paymentIdentifier.system,
        input.paymentIdentifier.value,
      ),
    },
    paymentDate: input.paymentDate,
    recipient: { reference: urn(ids.insurerId) },
    amount: money(input.amount, input.currency),
  } as FhirResource;
  return buildMessageBundle({
    environment: input.environment,
    event: NPHIES_EVENTS.PAYMENT_NOTICE,
    senderLicence: input.senderLicence,
    destinationLicence: input.payerLicence,
    sourceEndpoint: input.sourceEndpoint,
    destinationEndpoint: input.destinationEndpoint,
    focus: notice,
    resources: [provider, insurer],
    bundleId: input.ids?.bundleId,
    messageHeaderId: input.ids?.messageHeaderId,
    timestamp,
  });
}
