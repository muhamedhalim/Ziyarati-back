import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { User } from '../../entities/Auth&RBAC/User';
import { AuthModule } from '../auth/auth.module';
import { PlatformModule } from '../platform/platform.module';

import { PlatformUsersController } from './platform-users.controller';
import { PlatformUsersService } from './platform-users.service';

/**
 * Super Admin user directory + login-email correction. Reuses AuthModule
 * (invalidatePasswordSetupTokens / revokeAllForUser — the same session and
 * reset-link chokepoints password reset uses) and PlatformModule
 * (PlatformAdminAuditService, the platform-admin audit writer).
 */
@Module({
  imports: [TypeOrmModule.forFeature([User]), AuthModule, PlatformModule],
  controllers: [PlatformUsersController],
  providers: [PlatformUsersService],
})
export class PlatformUsersModule {}
