import { Injectable, OnModuleInit } from '@nestjs/common';

import { StorageLedgerService } from '../storage/storage-ledger.service';
import { UsageService } from './usage.service';

/**
 * SUB-09 — gives the storage ledger the one thing it cannot know on its own: the
 * clinic's effective byte ceiling. The ledger lives in the storage module, which
 * cannot import billing (billing imports storage); wiring the resolver at boot keeps
 * the dependency pointing one way while the plan, the admin override, purchased
 * capacity and the platform ceiling are still computed in exactly one place
 * ({@link UsageService.storageCap}).
 */
@Injectable()
export class StorageQuotaBinding implements OnModuleInit {
  constructor(
    private readonly ledger: StorageLedgerService,
    private readonly usage: UsageService,
  ) {}

  onModuleInit(): void {
    this.ledger.setCapResolver((tenantId, manager) =>
      this.usage.storageCap(tenantId, manager),
    );
  }
}
