import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { DataSource, IsNull } from 'typeorm';

import { ZatcaConnectedAccount } from '../../../entities/Zatca/ZatcaConnectedAccount';
import { ZatcaDevice } from '../../../entities/Zatca/ZatcaDevice';
import { ZatcaDocument } from '../../../entities/Zatca/ZatcaDocument';
import { ZATCA_XML_UPLOAD_POLICY } from '../../storage/storage.constants';
import { StorageService } from '../../storage/storage.service';
import { readSignedXmlIdentifiers } from '../documents/signed-xml-identifiers';
import { kindOf } from '../documents/zatca-kind';
import { requestRenders } from '../documents/zatca-render-request';
import { WafeqZatcaClient } from '../wafeq/wafeq-zatca.client';
import type { WafeqAccountContext } from '../wafeq/wafeq-zatca.types';

export const ZATCA_XML_DOC_TYPE = 'zatca-xml';

/**
 * Keeps the signed XML of every reported document in private storage (spec 021): it is the legal
 * electronic invoice, and the only copy we would otherwise have is the provider's. Wafeq's PDF is
 * never requested.
 */
@Injectable()
export class ZatcaArtifactsService {
  private readonly logger = new Logger('ZatcaArtifacts');

  constructor(
    private readonly dataSource: DataSource,
    private readonly client: WafeqZatcaClient,
    private readonly storage: StorageService,
  ) {}

  /** True when the XML is stored (now or before). A failure is retried by the sweep. */
  async archive(tenantId: string, documentId: string): Promise<boolean> {
    const documents = this.dataSource.getRepository(ZatcaDocument);
    const document = await documents.findOne({
      where: { id: documentId, tenantId },
    });
    if (!document || document.status !== 'REPORTED') return false;
    if (document.xml_storage_key && document.qr_code_data) return true;
    if (!document.wafeq_document_id) return false;
    const device = await this.dataSource
      .getRepository(ZatcaDevice)
      .findOneByOrFail({ id: document.device_id!, tenantId });
    const account = await this.dataSource
      .getRepository(ZatcaConnectedAccount)
      .findOneByOrFail({ id: device.connected_account_id, tenantId });
    const context: WafeqAccountContext = {
      environment: document.environment,
      connectedAccountId: account.wafeq_account_id!,
      branch: device.branch_label ?? undefined,
    };
    if (!document.qr_code_data) await this.fetchQr(context, document);
    if (document.xml_storage_key) return true;
    if (!this.storage.isConfigured()) return false;
    const response = await this.client.downloadDocumentXml(
      context,
      kindOf(document),
      document.wafeq_document_id,
    );
    if (!response.ok || typeof response.data !== 'string') return false;

    const buffer = Buffer.from(response.data, 'utf8');
    const identifiers = readSignedXmlIdentifiers(response.data);
    if (Object.values(identifiers).some((value) => value === null)) {
      // Still archived: it is the record. This only says our reading of its layout is wrong.
      this.logger.warn(
        `[zatca] ZATCA_XML_IDENTIFIERS_MISSING document=${documentId}`,
      );
    }
    const stored = await this.storage.upload(
      {
        tenantId,
        docType: ZATCA_XML_DOC_TYPE,
        originalName: `${document.document_number}.xml`,
        mimeType: 'application/xml',
        size: buffer.length,
        buffer,
        // A legal record is kept whatever the clinic's storage plan says.
        quota: 'exempt',
      },
      ZATCA_XML_UPLOAD_POLICY,
    );
    const updated = await documents.update(
      { id: documentId, tenantId, xml_storage_key: IsNull() },
      {
        xml_storage_key: stored.storageKey,
        xml_sha256: createHash('sha256').update(buffer).digest('hex'),
        xml_uuid: identifiers.uuid,
        xml_counter: identifiers.counter,
        xml_invoice_hash: identifiers.invoiceHash,
        xml_previous_hash: identifiers.previousHash,
      },
    );
    if (!updated.affected) {
      this.logger.warn(
        `[zatca] XML of document=${documentId} was stored twice; keeping the first`,
      );
      await this.storage.discardOrphan(stored.storageKey, tenantId);
    }
    return true;
  }

  /** A report can be adopted without its QR, and the invoice cannot be printed until it has one. */
  private async fetchQr(
    context: WafeqAccountContext,
    document: ZatcaDocument,
  ): Promise<void> {
    const response = await this.client.getDocument(
      context,
      kindOf(document),
      document.wafeq_document_id!,
    );
    const qr = response.ok ? response.data?.qr_code_data : undefined;
    if (!qr) return;
    await this.dataSource.transaction(async (manager) => {
      const updated = await manager.getRepository(ZatcaDocument).update(
        {
          id: document.id,
          tenantId: document.tenantId,
          qr_code_data: IsNull(),
        },
        { qr_code_data: qr },
      );
      if (updated.affected) {
        await requestRenders(manager, document);
      }
    });
  }
}
