import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AiConversation } from '../../entities/AI Agent/AiConversation';
import { AuditLog } from '../../entities/Auth&RBAC/AuditLog';
import { Customer } from '../../entities/CRM/Customer';
import { SubscriptionBillingModule } from '../subscription-billing/subscription-billing.module';
import { AiMemoryModule } from '../ai-memory/ai-memory.module';

import { GuestSessionService } from './guest-session.service';
import { GuestChatController } from './guest-chat.controller';

/**
 * Guest (anonymous) AI chat (Feature 1). Reuses `FreeAccessOverrideService`
 * (unmetered discovery tenant) + `AiMemoryService` (guest→patient conversion).
 * Signs guest tokens with the same access secret the gateway verifies — the
 * WebSocket gateway + orchestrator + engine are reused UNCHANGED.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Tenant, AiConversation, AuditLog, Customer]),
    SubscriptionBillingModule,
    AiMemoryModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_ACCESS_SECRET'),
        // Pin the algorithm so a token with another `alg` is refused (audit F-24).
        signOptions: { algorithm: 'HS256' as const },
        verifyOptions: { algorithms: ['HS256' as const] },
      }),
    }),
  ],
  controllers: [GuestChatController],
  providers: [GuestSessionService],
  exports: [GuestSessionService],
})
export class GuestChatModule {}
