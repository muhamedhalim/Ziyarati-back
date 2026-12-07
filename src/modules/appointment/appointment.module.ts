import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

// Appointment aggregate + its audit children
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentService } from '../../entities/Calendar&Appointments/AppointmentService';
import { AppointmentHistory } from '../../entities/Calendar&Appointments/AppointmentHistory';
import { AppointmentStatusLog } from '../../entities/Calendar&Appointments/AppointmentStatusLog';
import { AppointmentNote } from '../../entities/Calendar&Appointments/AppointmentNote';
import { AppointmentReschedule } from '../../entities/Calendar&Appointments/AppointmentReschedule';
import { AppointmentCancellation } from '../../entities/Calendar&Appointments/AppointmentCancellation';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';

// Reviews + referenced resources (read-only validation: same-tenant checks)
import { CustomerReview } from '../../entities/CRM/CustomerReview';
import { VisitFeedback } from '../../entities/CRM/VisitFeedback';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { Customer } from '../../entities/CRM/Customer';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { Service } from '../../entities/Services/Service';

import { SchedulingModule } from '../scheduling/scheduling.module';
import { ActivityLogModule } from '../activity-log/activity-log.module';
import { SubscriptionBillingModule } from '../subscription-billing/subscription-billing.module';
// The single answer to "can this clinic collect an online booking payment?" — config +
// DataSource only, so it does not pull the payments module into the appointments domain.
import { PaymentsCoreModule } from '../payments/payments-core.module';

import { AppointmentsService } from './appointment.service';
import { AppointmentReviewService } from './appointment-review.service';
import { ReviewModerationModule } from './review-moderation.module';
import { AppointmentPaymentListener } from './appointment-payment.listener';
import { AppointmentAuditService } from './appointment-audit.service';
import { VisitCheckoutService } from './visit-checkout.service';
import { VisitCheckoutController } from './visit-checkout.controller';
import { AppointmentController } from './appointment.controller';
import { ReviewController } from './review.controller';
import { VisitFeedbackController } from './visit-feedback.controller';
import { VisitFeedbackReadService } from './visit-feedback-read.service';

/**
 * Appointment Domain.
 *
 * Builds on the existing infrastructure:
 *  - RBAC (PermissionsGuard / @RequirePermissions) re-used from AuthModule;
 *  - ActiveTenantGuard + TenantContextService from the global core layer;
 *  - the global JwtAuthGuard (APP_GUARD) authenticates every request.
 *
 * `forFeature` registers the appointment aggregate, its audit tables, the
 * review table, and the referenced resources (branch/customer/staff/service)
 * which the service re-loads with a tenant filter for validation.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      Appointment,
      AppointmentService,
      AppointmentHistory,
      AppointmentStatusLog,
      AppointmentNote,
      AppointmentReschedule,
      AppointmentCancellation,
      CustomerReview,
      // READ-ONLY: quick-reply answers to review requests (gap 8).
      VisitFeedback,
      Branch,
      Customer,
      StaffProfile,
      Service,
      ScheduledNotification,
    ]),
    // The single availability engine — every booking path validates through it.
    SchedulingModule,
    // Usage-quota enforcement (UsageService) for appointment creation.
    SubscriptionBillingModule,
    // OnlinePaymentCapabilityService: decides PENDING_PAYMENT vs CONFIRMED at booking.
    PaymentsCoreModule,
    // The single clinic-wide audit INSERT path (ActivityAuditService), which
    // AppointmentAuditService delegates to.
    ActivityLogModule,
    // Spec 022 (T063) — clinic reports on reviews; platform moderation.
    ReviewModerationModule,
  ],
  controllers: [
    AppointmentController,
    ReviewController,
    VisitFeedbackController,
    VisitCheckoutController,
  ],
  // AppointmentPaymentListener bridges verified payment events → booking
  // confirmation (the ONLY payment-driven confirmation path; no redirects).
  providers: [
    AppointmentsService,
    AppointmentReviewService,
    AppointmentPaymentListener,
    AppointmentAuditService,
    VisitCheckoutService,
    VisitFeedbackReadService,
  ],
  exports: [
    AppointmentsService,
    AppointmentReviewService,
    AppointmentAuditService,
  ],
})
export class AppointmentModule {}
