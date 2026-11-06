import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';

import { User } from '../../entities/Auth&RBAC/User';
import { Role } from '../../entities/Auth&RBAC/Role';
import { Permission } from '../../entities/Auth&RBAC/Permission';
import { UserRole } from '../../entities/Auth&RBAC/UserRole';
import { RolePermission } from '../../entities/Auth&RBAC/RolePermission';
import { RefreshToken } from '../../entities/Auth&RBAC/RefreshToken';
import { PasswordReset } from '../../entities/Auth&RBAC/PasswordReset';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { Patient } from '../../entities/Patients/Patient';
import { AuditLog } from '../../entities/Auth&RBAC/AuditLog';
<<<<<<< HEAD
=======
import { UserMfa } from '../../entities/Auth&RBAC/UserMfa';
import { UserMfaRecoveryCode } from '../../entities/Auth&RBAC/UserMfaRecoveryCode';
import { MfaService } from './mfa/mfa.service';
import { MfaController } from './mfa/mfa.controller';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

import { AuthService } from './auth.service';
import { RolesService } from './roles.service';
import { PermissionsService } from './permissions.service';
import { PatientService } from './patient.service';
import { CookieService } from './cookie.service';
import { LoginProtectionService } from './login-protection.service';
<<<<<<< HEAD
=======
import { PrincipalCacheService } from './principal-cache.service';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

import { AuthController } from './auth.controller';
import { RolesController } from './roles.controller';
import { PermissionsController } from './permissions.controller';

import { JwtStrategy } from './strategies/jwt.strategy';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { RolesGuard } from './guards/roles.guard';
import { PermissionsGuard } from './guards/permissions.guard';

import { SubscriptionBillingModule } from '../subscription-billing/subscription-billing.module';
import { PlatformModule } from '../platform/platform.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      Role,
      Permission,
      UserRole,
      RolePermission,
      RefreshToken,
      PasswordReset,
      Tenant,
      Patient,
      AuditLog,
<<<<<<< HEAD
=======
      UserMfa,
      UserMfaRecoveryCode,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    ]),
    PassportModule,
    // Per-operation secrets/TTLs are passed explicitly when signing (access vs
    // refresh use different secrets), so the module registration stays empty.
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: () => ({}),
    }),
    ConfigModule,
    // Provides UsageService for plan-limit enforcement (max_users).
    SubscriptionBillingModule,
    // Provides SystemSettingService for registration gate (allow_tenant_registration).
    PlatformModule,
  ],
  controllers: [AuthController, MfaController, RolesController, PermissionsController],
  providers: [
    AuthService,
    PrincipalCacheService,
    MfaService,
    RolesService,
    PermissionsService,
    PatientService,
    CookieService,
    LoginProtectionService,
    JwtStrategy,
    JwtAuthGuard,
    RolesGuard,
    PermissionsGuard,
  ],
  exports: [AuthService, RolesService, PermissionsService],
})
export class AuthModule {}
