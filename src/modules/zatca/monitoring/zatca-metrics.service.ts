import { Injectable, Logger } from '@nestjs/common';
import { Counter, Gauge } from 'prom-client';
import { DataSource } from 'typeorm';

import { MetricsService } from '../../../metrics/metrics.service';

/**
 * E-invoicing gauges on `GET /metrics` (spec 021, phase 9), read from the database when scraped.
 * Labels are closed sets (environment, status, reason code): never a clinic or a document.
 */
@Injectable()
export class ZatcaMetricsService {
  private readonly logger = new Logger('ZatcaMetrics');
  private readonly webhooks: Counter<'outcome'>;

  constructor(
    private readonly dataSource: DataSource,
    metrics: MetricsService,
  ) {
    const registers = [metrics.registry];
    this.webhooks = new Counter({
      name: 'zatca_webhook_deliveries_total',
      help: 'Provider deliveries by what was done with them; "rejected" is a bad signature.',
      labelNames: ['outcome'] as const,
      registers,
    });
    this.gauge(
      registers,
      'zatca_documents',
      'E-invoices by environment and status.',
      ['environment', 'status'],
      `SELECT "environment", "status", count(*)::float AS value
         FROM "zatca_documents" GROUP BY 1, 2`,
    );
    this.gauge(
      registers,
      'zatca_stopped_documents',
      'E-invoices that will not move by themselves, or are waiting on a device, by reason code.',
      ['environment', 'reason'],
      `SELECT "environment", COALESCE("status_reason", 'NONE') AS reason, count(*)::float AS value
         FROM "zatca_documents"
        WHERE "status" IN ('BLOCKED', 'FAILED', 'REJECTED', 'AWAITING_DEVICE')
        GROUP BY 1, 2`,
    );
    this.gauge(
      registers,
      'zatca_oldest_unreported_age_seconds',
      'Age of the oldest e-invoice not yet reported; ZATCA allows 24 hours for a simplified invoice.',
      ['environment'],
      `SELECT d."environment",
              EXTRACT(EPOCH FROM now() - min(CASE WHEN d."source_type" = 'INVOICE'
                                                  THEN i."issued_at" ELSE d."created_at" END))::float AS value
         FROM "zatca_documents" d
         JOIN "invoices" i ON i."id" = d."invoice_id"
        WHERE d."status" NOT IN ('REPORTED', 'CANCELLED', 'NOT_REQUIRED')
        GROUP BY 1`,
    );
  }

  webhook(
    outcome:
      | 'rejected'
      | 'duplicate'
      | 'REFRESH'
      | 'IGNORED'
      | 'UNKNOWN_DOCUMENT',
  ): void {
    this.webhooks.inc({ outcome: outcome.toLowerCase() });
  }

  private gauge(
    registers: MetricsService['registry'][],
    name: string,
    help: string,
    labelNames: string[],
    sql: string,
  ): void {
    const read = async () => {
      try {
        return (await this.dataSource.query(sql)) as Array<
          Record<string, string | number>
        >;
      } catch (err) {
        // A scrape must not fail because one figure could not be read.
        this.logger.warn(`${name} unavailable: ${(err as Error)?.name}`);
        return [];
      }
    };
    new Gauge({
      name,
      help,
      labelNames,
      registers,
      async collect() {
        const rows = await read();
        this.reset();
        for (const { value, ...labels } of rows) {
          this.set(labels, Number(value));
        }
      },
    });
  }
}
