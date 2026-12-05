import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { createSmsProvider } from './sms-provider.registry';
import { SmsService } from './sms.service';
import { SMS_PROVIDER } from './sms.tokens';

/**
 * Spec 022 — SMS seam. Exports `SmsService` only; the provider token stays private to this
 * module, so nothing outside it can reach a concrete provider.
 */
@Module({
  providers: [
    {
      provide: SMS_PROVIDER,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => createSmsProvider(config),
    },
    SmsService,
  ],
  exports: [SmsService],
})
export class SmsModule {}
