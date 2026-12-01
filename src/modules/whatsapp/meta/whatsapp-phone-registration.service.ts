import { randomInt } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';

import { WhatsappAccount } from '../../../entities/WhatsApp/WhatsappAccount';
import { AppError, ErrorCode } from '../../../common/errors';
import { EncryptionService } from '../../../common/crypto/encryption.service';
import { MetaGraphClient } from './meta-graph.client';
import {
  WHATSAPP_CONNECTION_STATUS,
  WHATSAPP_ONBOARDING_TYPE,
  WHATSAPP_REGISTRATION_ERROR,
  WHATSAPP_REGISTRATION_STATUS,
} from '../whatsapp.constants';

export interface RegistrationOutcome {
  registrationStatus: string;
  registrationError: string | null;
}

/** Meta phone `status` values only a registered number can report. */
const LIVE_PHONE_STATUSES = [
  'CONNECTED',
  'FLAGGED',
  'RESTRICTED',
  'RATE_LIMITED',
];

/** Graph error code → what the clinic can do about it. */
const ERROR_BY_META_CODE: Record<number, string> = {
  133005: WHATSAPP_REGISTRATION_ERROR.PIN_REQUIRED,
  133006: WHATSAPP_REGISTRATION_ERROR.PHONE_NOT_VERIFIED,
  133008: WHATSAPP_REGISTRATION_ERROR.PIN_THROTTLED,
  133009: WHATSAPP_REGISTRATION_ERROR.PIN_THROTTLED,
  133016: WHATSAPP_REGISTRATION_ERROR.RATE_LIMITED,
};

/**
 * Cloud API registration of a clinic's STANDARD number, and nothing else.
 *
 * PIN rules: generated here with a CSPRNG, written ENCRYPTED to the row BEFORE
 * Meta is called (a lost response must not lose the PIN Meta accepted), claimed
 * with a conditional update so two concurrent attempts use the same one, and
 * never returned or logged.
 *
 * Coexistence numbers are never registered: refused by onboarding type, and
 * again if Meta itself reports the number as on the WhatsApp Business app.
 */
@Injectable()
export class WhatsappPhoneRegistrationService {
  private readonly logger = new Logger('WhatsappPhoneRegistrationService');

  constructor(
    @InjectRepository(WhatsappAccount)
    private readonly accounts: Repository<WhatsappAccount>,
    private readonly graph: MetaGraphClient,
    private readonly encryption: EncryptionService,
  ) {}

  /** Owner-triggered registration of an already-connected account. */
  async registerAccount(tenantId: string, accountId: string, pin?: string) {
    const account = await this.accounts.findOne({
      where: { id: accountId, tenant: { id: tenantId }, deleted_at: IsNull() },
    });
    if (!account) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'WhatsApp account not found',
      });
    }
    if (account.onboarding_type === WHATSAPP_ONBOARDING_TYPE.COEXISTENCE) {
      this.refuse(
        'This number is used by the WhatsApp Business app and must not be registered.',
      );
    }
    const expired =
      !!account.token_expires_at &&
      account.token_expires_at.getTime() <= Date.now();
    if (
      account.connection_status !== WHATSAPP_CONNECTION_STATUS.CONNECTED ||
      expired ||
      !account.phone_number_id ||
      !account.access_token
    ) {
      this.refuse('Reconnect this WhatsApp number before registering it.');
    }

    const outcome = await this.ensureRegistered(
      tenantId,
      account,
      this.encryption.decrypt(account.access_token) as string,
      pin,
    );
    return { accountId: account.id, ...outcome };
  }

  /**
   * Records the number as registered, registering it first when Meta says it is
   * not. Throws only when Meta cannot be asked (nothing is registered blind);
   * a refused registration is recorded and returned.
   */
  async ensureRegistered(
    tenantId: string,
    account: Pick<
      WhatsappAccount,
      'id' | 'phone_number_id' | 'registration_error'
    >,
    token: string,
    pin?: string,
  ): Promise<RegistrationOutcome> {
    const phoneNumberId = account.phone_number_id as string;
    const meta = await this.graph.getPhoneRegistrationStatus(
      phoneNumberId,
      token,
    );
    const seen = {
      ...(meta.platformType ? { platform_type: meta.platformType } : {}),
      ...(meta.isOnBizApp !== undefined
        ? { is_on_biz_app: meta.isOnBizApp }
        : {}),
    };

    if (meta.isOnBizApp === true) {
      return this.record(
        account.id,
        WHATSAPP_REGISTRATION_STATUS.NOT_REQUIRED,
        null,
        seen,
      );
    }
    if (
      LIVE_PHONE_STATUSES.includes(meta.status ?? '') &&
      meta.platformType !== 'NOT_APPLICABLE' &&
      meta.platformType !== 'ON_PREMISE'
    ) {
      return this.record(
        account.id,
        WHATSAPP_REGISTRATION_STATUS.REGISTERED,
        null,
        seen,
      );
    }
    // Retrying a PIN Meta already refused only burns the 72-hour allowance.
    if (
      !pin &&
      account.registration_error === WHATSAPP_REGISTRATION_ERROR.PIN_REQUIRED
    ) {
      return this.record(
        account.id,
        WHATSAPP_REGISTRATION_STATUS.NOT_REGISTERED,
        WHATSAPP_REGISTRATION_ERROR.PIN_REQUIRED,
        seen,
      );
    }

    const usedPin = pin ?? (await this.claimPin(tenantId, account));
    try {
      await this.graph.registerPhoneNumber(phoneNumberId, token, usedPin);
    } catch (err) {
      const metaCode = (err as AppError)?.internalContext?.metaCode as
        | number
        | undefined;
      const reason =
        ERROR_BY_META_CODE[metaCode ?? -1] ??
        WHATSAPP_REGISTRATION_ERROR.FAILED;
      this.logger.warn(
        `META_PHONE_REGISTRATION_FAILED tenant=${tenantId} phone=${phoneNumberId} reason=${reason} code=${metaCode ?? '-'}`,
      );
      return this.record(
        account.id,
        WHATSAPP_REGISTRATION_STATUS.NOT_REGISTERED,
        reason,
        {
          ...seen,
          // A stored PIN Meta rejected is worthless; a mistyped one changes nothing.
          ...(!pin && reason === WHATSAPP_REGISTRATION_ERROR.PIN_REQUIRED
            ? { registration_pin: null }
            : {}),
        },
      );
    }

    this.logger.log(
      `META_PHONE_REGISTERED tenant=${tenantId} phone=${phoneNumberId}`,
    );
    return this.record(
      account.id,
      WHATSAPP_REGISTRATION_STATUS.REGISTERED,
      null,
      {
        ...seen,
        platform_type: 'CLOUD_API',
        registered_at: new Date(),
        registration_pin: this.encryption.encrypt(usedPin),
      },
    );
  }

  /**
   * The row's PIN, creating one if it has none. A number removed and connected
   * again still has two-step on at Meta, so its earlier PIN is carried over.
   */
  private async claimPin(
    tenantId: string,
    account: Pick<WhatsappAccount, 'id' | 'phone_number_id'>,
  ): Promise<string> {
    const current = await this.readPin(account.id);
    if (current) return this.encryption.decrypt(current) as string;

    const removed = await this.accounts.findOne({
      where: {
        tenant: { id: tenantId },
        phone_number_id: account.phone_number_id,
        deleted_at: Not(IsNull()),
        registration_pin: Not(IsNull()),
      },
      select: { id: true, registration_pin: true, deleted_at: true },
      order: { deleted_at: 'DESC' },
      withDeleted: true,
    });
    const candidate =
      removed?.registration_pin ??
      (this.encryption.encrypt(
        String(randomInt(0, 1_000_000)).padStart(6, '0'),
      ) as string);
    await this.accounts.update(
      { id: account.id, registration_pin: IsNull() },
      { registration_pin: candidate },
    );
    // Re-read: a concurrent attempt may have claimed first.
    return this.encryption.decrypt(
      (await this.readPin(account.id)) as string,
    ) as string;
  }

  private async readPin(accountId: string): Promise<string | null> {
    const row = await this.accounts.findOne({
      where: { id: accountId },
      select: { id: true, registration_pin: true },
    });
    return row?.registration_pin ?? null;
  }

  private async record(
    accountId: string,
    status: string,
    error: string | null,
    extra: Partial<WhatsappAccount>,
  ): Promise<RegistrationOutcome> {
    await this.accounts.update(accountId, {
      ...extra,
      registration_status: status,
      registration_error: error,
    });
    return { registrationStatus: status, registrationError: error };
  }

  private refuse(message: string): never {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, { message });
  }
}
