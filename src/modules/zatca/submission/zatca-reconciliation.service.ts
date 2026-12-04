import { Injectable, Logger } from '@nestjs/common';
import { DataSource, In, IsNull, LessThanOrEqual, Not } from 'typeorm';

import { ZatcaDevice } from '../../../entities/Zatca/ZatcaDevice';
import { ZatcaDocument } from '../../../entities/Zatca/ZatcaDocument';
import { DeviceRecoveryService } from '../onboarding/device-recovery.service';
import { ZatcaConfig } from '../zatca.config';
import { ZatcaArtifactsService } from './zatca-artifacts.service';
import { ZatcaInvariantSweeperService } from './zatca-invariant-sweeper.service';
import { ZatcaSubmissionService } from './zatca-submission.service';

const DUE_BATCH = 200;
const SIDE_BATCH = 50;
const WEBHOOK_RETENTION_DAYS = 90;

export interface ZatcaSweepResult {
  processed: number;
  repaired: number;
  archived: number;
  overdue: number;
}

/**
 * The periodic sweep (spec 021, plan §D.5 flow 6) and the source of truth for progress: expired
 * leases, documents that are due, XML not yet archived, missing obligations, registrations left
 * unanswered, and invoices close to the 24-hour reporting limit. Every step is safe to repeat and
 * one failure never stops the rest.
 */
@Injectable()
export class ZatcaReconciliationService {
  private readonly logger = new Logger('ZatcaReconciliation');

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ZatcaConfig,
    private readonly submission: ZatcaSubmissionService,
    private readonly sweeper: ZatcaInvariantSweeperService,
    private readonly artifacts: ZatcaArtifactsService,
    private readonly devices: DeviceRecoveryService,
  ) {}

  /** `keepAlive` renews the caller's lock; the run stops once it is lost. */
  async run(
    options: { keepAlive?: () => Promise<boolean> } = {},
  ): Promise<ZatcaSweepResult> {
    const result = { processed: 0, repaired: 0, archived: 0, overdue: 0 };
    if (this.config.mode === 'disabled') return result;
    const alive = options.keepAlive ?? (async () => true);

    result.repaired = await this.sweeper.repair();
    for (const document of await this.stoppedButVoided()) {
      if (!(await alive())) return result;
      await this.safely(`voided=${document.id}`, () =>
        this.submission.dropVoided(document.tenantId, document.id),
      );
    }
    for (const document of await this.due()) {
      if (!(await alive())) return result;
      await this.safely(`document=${document.id}`, async () => {
        await this.submission.process(document.tenantId, document.id);
        result.processed += 1;
      });
    }
    for (const document of await this.unarchived()) {
      if (!(await alive())) return result;
      await this.safely(`xml=${document.id}`, async () => {
        if (await this.artifacts.archive(document.tenantId, document.id)) {
          result.archived += 1;
        }
      });
    }
    for (const device of await this.unsettledDevices()) {
      if (!(await alive())) return result;
      await this.safely(`device=${device.id}`, () =>
        this.devices.recover(device),
      );
    }
    result.overdue = await this.alertOverdue();
    await this.alertOperator();
    await this.forgetDeliveries();
    return result;
  }

  private due(): Promise<ZatcaDocument[]> {
    const documents = this.dataSource.getRepository(ZatcaDocument);
    const now = LessThanOrEqual(new Date());
    return documents.find({
      where: [
        {
          status: In([
            'PENDING',
            'AWAITING_DEVICE',
            'UNKNOWN',
            'SUBMITTED',
            'ERROR',
            'WAITING_DEPENDENCY',
          ]),
          next_attempt_at: now,
        },
        { status: 'SUBMITTING', lease_expires_at: now },
      ],
      select: { id: true, tenantId: true, next_attempt_at: true },
      order: { next_attempt_at: 'ASC' },
      take: DUE_BATCH,
    });
  }

  /** Voided while it might have been filed, then refused or held: never filed after all. */
  private stoppedButVoided(): Promise<Array<{ id: string; tenantId: string }>> {
    return this.dataSource.query(
      `SELECT d."id", d."tenantId"
         FROM "zatca_documents" d
         JOIN "invoices" i ON i."id" = d."invoice_id" AND i."tenantId" = d."tenantId"
        WHERE d."source_type" = 'INVOICE' AND d."status" IN ('BLOCKED', 'FAILED', 'REJECTED')
          AND i."status" = 'VOID'
        LIMIT ${SIDE_BATCH}`,
    );
  }

  private unarchived(): Promise<ZatcaDocument[]> {
    const reported = {
      status: 'REPORTED' as const,
      wafeq_document_id: Not(IsNull()),
    };
    return this.dataSource.getRepository(ZatcaDocument).find({
      where: [
        { ...reported, xml_storage_key: IsNull() },
        { ...reported, qr_code_data: IsNull() },
      ],
      select: { id: true, tenantId: true, created_at: true },
      order: { created_at: 'ASC' },
      take: SIDE_BATCH,
    });
  }

  private unsettledDevices(): Promise<ZatcaDevice[]> {
    return this.dataSource.getRepository(ZatcaDevice).find({
      where: { status: In(['REGISTERING', 'UNKNOWN']) },
      order: { attempt_started_at: 'ASC' },
      take: SIDE_BATCH,
    });
  }

  /** A simplified invoice or note must reach ZATCA within 24 hours of issue. */
  private async alertOverdue(): Promise<number> {
    const [row]: Array<{ count: number; oldest: Date | null }> =
      await this.dataSource.query(
        `SELECT count(*)::int AS count, min(due."issued") AS oldest
           FROM (SELECT CASE WHEN d."source_type" = 'INVOICE' THEN i."issued_at"
                             ELSE d."created_at" END AS "issued"
                   FROM "zatca_documents" d
                   JOIN "invoices" i ON i."id" = d."invoice_id"
                  WHERE d."status" NOT IN ('REPORTED', 'CANCELLED', 'NOT_REQUIRED')) due
          WHERE due."issued" <= now() - make_interval(hours => $1)`,
        [this.config.reportingAlertHours],
      );
    const count = Number(row?.count ?? 0);
    if (count > 0) {
      this.logger.error(
        `[zatca] ZATCA_REPORTING_OVERDUE count=${count} oldestIssuedAt=${row.oldest?.toISOString()}`,
      );
    }
    return count;
  }

  /** Stopped documents whose cause only the platform can remove. */
  private async alertOperator(): Promise<void> {
    const rows: Array<{ reason: string; count: number }> =
      await this.dataSource.query(
        `SELECT "status_reason" AS reason, count(*)::int AS count
           FROM "zatca_documents"
          WHERE "status" NOT IN ('REPORTED', 'CANCELLED', 'NOT_REQUIRED')
            AND "status_reason" IN ('CALCULATION_MISMATCH', 'PAYMENT_REQUIRED', 'PROVIDER_AUTH',
                                    'PROVIDER_CONFIG', 'BUILD_ERROR')
          GROUP BY 1`,
      );
    for (const row of rows) {
      this.logger.error(
        `[zatca] ZATCA_OPERATOR_ATTENTION reason=${row.reason} count=${row.count}`,
      );
    }
  }

  /** A delivery is kept long enough to recognise a repeat, and no longer. */
  private async forgetDeliveries(): Promise<void> {
    await this.dataSource.query(
      `DELETE FROM "zatca_webhook_events"
        WHERE "received_at" < now() - make_interval(days => $1)`,
      [WEBHOOK_RETENTION_DAYS],
    );
  }

  private async safely(what: string, step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (err) {
      // The class only: a database message can quote a row.
      this.logger.error(
        `[zatca] sweep failed for ${what}: ${(err as Error)?.name}`,
      );
    }
  }
}
