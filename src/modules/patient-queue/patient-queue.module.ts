import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { QueueEntry } from '../../entities/Calendar&Appointments/QueueEntry';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { QueuePendingResolution } from '../../entities/Calendar&Appointments/QueuePendingResolution';

import { PatientQueueService } from './patient-queue.service';
import { QueuePendingService } from './queue-pending.service';
import { PatientQueueController } from './patient-queue.controller';
import { PatientQueueListener } from './patient-queue.listener';

import { AppointmentModule } from '../appointment/appointment.module';
import { ActivityLogModule } from '../activity-log/activity-log.module';

/**
 * Spec 014 (Clinic Platform Completion) — walk-in / day-of queue management
 * (US10). Named `patient-queue` (not `queue`) to avoid colliding with the
 * infrastructure directory `src/queue/`. Scaffolded empty in T006;
 * providers and the controller land here (T169-T173).
 *
 * `PatientQueueService` is exported so `WorkerModule` can reuse it for the
 * `platform.queueDayClose` sweep (T174) — same "processors reuse existing
 * domain modules" shape as `WaitlistModule`/`PlatformProcessor`.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      QueueEntry,
      Appointment,
      Branch,
      QueuePendingResolution,
    ]),
    AppointmentModule,
    // The single clinic-wide audit INSERT path (ActivityAuditService).
    ActivityLogModule,
  ],
  controllers: [PatientQueueController],
  providers: [PatientQueueService, PatientQueueListener, QueuePendingService],
  exports: [PatientQueueService],
})
export class PatientQueueModule {}
