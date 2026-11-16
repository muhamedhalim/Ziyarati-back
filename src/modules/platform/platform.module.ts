import { forwardRef, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';

import { SubscriptionBillingModule } from '../subscription-billing/subscription-billing.module';

import { ApiKey } from '../../entities/System/ApiKey';
import { ApiLog } from '../../entities/System/ApiLog';
import { WebhookLog } from '../../entities/System/WebhookLog';
import { WebhookEndpoint } from '../../entities/System/WebhookEndpoint';
import { WebhookDelivery } from '../../entities/System/WebhookDelivery';
import { FileUpload } from '../../entities/System/FileUpload';
import { SystemSetting } from '../../entities/System&Lookup/SystemSetting';
import { AuditLog } from '../../entities/Auth&RBAC/AuditLog';
import { OutboxJob } from '../../entities/Campaigns/OutboxJob';

import { ApiKeyService } from './api-key.service';
import { ApiKeyAuditService } from './api-key-audit.service';
import { PlatformAdminAuditService } from './platform-admin-audit.service';
import { ApiLogService } from './api-log.service';
import { WebhookLogService } from './webhook-log.service';
import { WebhookEndpointService } from './webhook-endpoint.service';
import { WebhookDeliveryService } from './webhook-delivery.service';
import { WebhookAuditService } from './webhook-audit.service';
import { WebhookEventListener } from './webhook-event.listener';
import { FileUploadService } from './file-upload.service';
import { StorageModule } from '../storage/storage.module';
import { SystemSettingService } from './system-setting.service';
import { PlatformMaintenanceService } from './platform-maintenance.service';
import { MaintenanceGuard } from './guards/maintenance.guard';
import { PlatformSpecialtiesService } from './platform-specialties.service';

import { ApiKeyController } from './api-key.controller';
import { ApiLogController } from './api-log.controller';
import { WebhookLogController } from './webhook-log.controller';
import { WebhookEndpointController } from './webhook-endpoint.controller';
import { WebhookDeliveryController } from './webhook-delivery.controller';
import { FileUploadController } from './file-upload.controller';
import { SystemSettingController } from './system-setting.controller';
import { PlatformSpecialtiesController } from './platform-specialties.controller';
import { DeveloperDocsController } from './developer-docs/developer-docs.controller';
import { DeveloperDocsRegistry } from './developer-docs/developer-docs.registry';

import { ApiKeyAuthGuard } from './guards/api-key-auth.guard';
import { IntegrationScopeGuard } from './guards/integration-scope.guard';
import { ApiLoggingInterceptor } from './interceptors/api-logging.interceptor';

/**
 * Platform / Integration Domain — infrastructure, not a business domain.
 *
 * Wired capabilities:
 *  - API-key AUTH for external M2M routes — ApiKeyAuthGuard (+ @ApiKeyProtected):
 *    hash → active → expiry → tenant status → integration scopes → per-key rate
 *    limit, with throttled last_used_at. Scopes are validated against the
 *    caller's own RBAC permissions at issuance (integration-scopes.constants.ts)
 *    and every lifecycle mutation is audited (ApiKeyAuditService).
 *  - API request observability — ApiLoggingInterceptor (global APP_INTERCEPTOR),
 *    non-blocking, sampled, attributed to the API key when one authenticated
 *    the request.
 *  - Webhook audit — WebhookLogService.record (payloads redacted of secrets).
 *  - Outbound webhooks (Phase 2) — WebhookEndpointService (tenant-registered
 *    endpoints, encrypted secret, strict event allowlist), WebhookEventListener
 *    (bridges EXISTING appointment/payment domain events to fan-out),
 *    WebhookDeliveryService (queue-based async delivery, tenant-scoped
 *    history + replay). Actual HTTP delivery runs in the worker process
 *    (WebhookDeliveryProcessor) — see worker.module.ts.
 *  - File-upload metadata — quota + URL safety enforced (storage external).
 *  - Platform settings — super-admin only, typed registry.
 *  - Retention — PlatformMaintenanceService purges aged logs (worker job).
 *
 * TWO ownership models: TENANT-OWNED (ApiKey/ApiLog/WebhookLog/WebhookEndpoint/
 * WebhookDelivery/FileUpload) and PLATFORM-OWNED (SystemSetting, super-admin).
 *
 * SystemSettingService and MaintenanceGuard are exported so other modules can
 * consume typed settings without duplicating the entity registration.
 * PlatformAdminAuditService is exported so Payments and Subscription-Billing
 * (both of which already import this module) can record platform-admin
 * mutations at their own service seam without a second audit mechanism (FND-015).
 */
@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forFeature([
      ApiKey,
      ApiLog,
      WebhookLog,
      WebhookEndpoint,
      WebhookDelivery,
      FileUpload,
      SystemSetting,
      AuditLog,
      OutboxJob,
    ]),
    // MUTUAL by necessity: SubscriptionBillingModule imports this module for
    // SystemSettingService, and `FileUploadService` needs `UsageService` to
    // apply the plan's own `max_storage_bytes` / `max_uploaded_files` caps
    // alongside the platform-wide `TENANT_QUOTA_GB` setting. `forwardRef` is
    // the supported resolution and is already used between WhatsappModule and
    // NotificationsModule for the same reason.
    forwardRef(() => SubscriptionBillingModule),
    // SUB-09: `FileUploadService` judges storage on the ledger's real bytes.
    StorageModule,
  ],
  controllers: [
    ApiKeyController,
    ApiLogController,
    WebhookLogController,
    WebhookEndpointController,
    WebhookDeliveryController,
    FileUploadController,
    SystemSettingController,
    PlatformSpecialtiesController,
    DeveloperDocsController,
  ],
  providers: [
    ApiKeyService,
    ApiKeyAuditService,
    PlatformAdminAuditService,
    ApiLogService,
    WebhookLogService,
    WebhookEndpointService,
    WebhookDeliveryService,
    WebhookAuditService,
    WebhookEventListener,
    FileUploadService,
    SystemSettingService,
    PlatformMaintenanceService,
    MaintenanceGuard,
    PlatformSpecialtiesService,
    DeveloperDocsRegistry,
    ApiKeyAuthGuard,
    IntegrationScopeGuard,
    { provide: APP_INTERCEPTOR, useClass: ApiLoggingInterceptor },
  ],
  exports: [
    ApiKeyService,
    ApiLogService,
    WebhookLogService,
    WebhookEndpointService,
    WebhookDeliveryService,
    PlatformMaintenanceService,
    ApiKeyAuthGuard,
    IntegrationScopeGuard,
    SystemSettingService,
    MaintenanceGuard,
    PlatformAdminAuditService,
  ],
})
export class PlatformModule {}
