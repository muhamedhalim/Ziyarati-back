import { IsNull, type DataSource } from 'typeorm';

import { ResourcePriceCatalog } from '../../src/entities/ResourcePricing/ResourcePriceCatalog';
import { ResourcePricePackage } from '../../src/entities/ResourcePricing/ResourcePricePackage';

/**
 * Add-on packages for e2e specs (2026-11-18 reorganisation): owners now buy an
 * admin-defined PACKAGE (quantity + total price), never `itemKey × quantity`.
 *
 * `ensureAddonPackage` makes (or reuses) a live, active package (it never
 * activates the add-on itself). `addonPurchaseBody` keeps older specs' arithmetic stable: it
 * builds the package that the legacy `quantity` lots would have bought at the
 * catalog row's legacy per-lot price (`unit_price_minor`, still set by each
 * spec's own setup helper) — so `total_minor` and `delta_units` are unchanged.
 */
export async function ensureAddonPackage(
  ds: DataSource,
  itemKey: string,
  quantity: number,
  totalPriceMinor: number,
  currency?: string,
): Promise<string> {
  const catalogRepo = ds.getRepository(ResourcePriceCatalog);
  // Never (re)activates the add-on: each spec's own setup decides that, and a
  // spec that deactivated it must still see the refusal.
  const item = await catalogRepo.findOneOrFail({ where: { item_key: itemKey } });
  const repo = ds.getRepository(ResourcePricePackage);
  const cur = currency ?? item.currency;
  const existing = await repo.findOne({
    where: { item_key: itemKey, quantity: String(quantity), currency: cur, archived_at: IsNull() },
  });
  if (existing) {
    if (existing.total_price_minor !== String(totalPriceMinor) || !existing.is_active) {
      existing.total_price_minor = String(totalPriceMinor);
      existing.is_active = true;
      await repo.save(existing);
    }
    return existing.id;
  }
  const saved = await repo.save(
    repo.create({
      catalogItem: { id: item.id } as ResourcePriceCatalog,
      item_key: itemKey,
      quantity: String(quantity),
      total_price_minor: String(totalPriceMinor),
      currency: cur,
      is_active: true,
      sort_order: 0,
    }),
  );
  return saved.id;
}

/** `{ packageId, idempotencyKey? }` for the package equal to `lots` legacy catalog lots. */
export async function addonPurchaseBody(
  ds: DataSource,
  itemKey: string,
  lots: number,
  idempotencyKey?: string,
): Promise<{ packageId: string; idempotencyKey?: string }> {
  const item = await ds
    .getRepository(ResourcePriceCatalog)
    .findOneOrFail({ where: { item_key: itemKey } });
  const quantity = lots * Number(item.unit_size);
  const total = lots * Number(item.unit_price_minor);
  const packageId = await ensureAddonPackage(ds, itemKey, quantity, total);
  return idempotencyKey === undefined ? { packageId } : { packageId, idempotencyKey };
}
