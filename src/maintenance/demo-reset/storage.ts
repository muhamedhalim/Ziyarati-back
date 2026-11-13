/**
 * Object-storage seam for the demo reset. The engine only needs three things from a bucket, so it
 * depends on this interface; production uses `StorageService` (the one place that knows the key
 * layout `<tenantId>/<docType>/<uuid>.<ext>`), tests use an in-memory fake with failure injection.
 *
 * Objects are purged only AFTER the database commit (an S3 delete cannot be rolled back), and a
 * failure is reported per clinic prefix, never hidden. Purging an empty or already-purged prefix
 * is a normal, successful no-op, which is what makes a re-run safe.
 */
import type { StorageService } from '../../modules/storage/storage.service';

export interface PrefixInventory {
  objects: number;
  bytes: number;
}

export interface ResetStorage {
  /** Human label for the report (bucket name), never a credential. */
  readonly label: string;
  /** Current objects under `<tenantId>/`. */
  inventory(tenantId: string): Promise<PrefixInventory>;
  /** Removes every version and delete marker under `<tenantId>/`. Throws on any failure. */
  purge(tenantId: string): Promise<{ versionsRemoved: number }>;
  /** Top-level prefixes in the bucket (clinic ids, plus anything that should not be there). */
  topLevelPrefixes(): Promise<string[]>;
}

export class StorageServiceAdapter implements ResetStorage {
  constructor(
    private readonly storage: StorageService,
    readonly label: string,
  ) {}

  async inventory(tenantId: string): Promise<PrefixInventory> {
    let objects = 0;
    let bytes = 0;
    let token: string | undefined;
    do {
      const page = await this.storage.listTenantObjects(tenantId, token);
      for (const o of page.objects) {
        objects += 1;
        bytes += o.size;
      }
      token = page.next;
    } while (token);
    return { objects, bytes };
  }

  purge(tenantId: string): Promise<{ versionsRemoved: number }> {
    return this.storage.purgeTenantPrefix(tenantId);
  }

  topLevelPrefixes(): Promise<string[]> {
    return this.storage.listTopLevelPrefixes();
  }
}
