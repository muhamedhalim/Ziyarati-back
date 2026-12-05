/**
 * Inserts a row filling every NOT NULL column that has no default with a type-appropriate dummy
 * value, so integration tests can create tenants/customers without tracking every schema change.
 */
import { randomUUID } from 'node:crypto';

export type Query = (sql: string, params?: unknown[]) => Promise<any[]>;

export async function insertFilled(
  q: Query,
  table: string,
  fixed: Record<string, unknown>,
): Promise<string> {
  const required = (await q(
    `SELECT column_name, data_type, udt_name FROM information_schema.columns
      WHERE table_name = $1 AND is_nullable = 'NO' AND column_default IS NULL`,
    [table],
  )) as Array<{ column_name: string; data_type: string; udt_name: string }>;
  const values: Record<string, unknown> = { ...fixed };
  for (const c of required) {
    if (c.column_name in fixed) continue;
    if (c.data_type === 'uuid') values[c.column_name] = randomUUID();
    else if (c.data_type === 'boolean') values[c.column_name] = false;
    else if (/int|numeric/.test(c.data_type)) values[c.column_name] = 0;
    else if (/timestamp|date/.test(c.data_type))
      values[c.column_name] = new Date();
    else if (c.data_type === 'USER-DEFINED') {
      const [e] = await q(
        `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 LIMIT 1`,
        [c.udt_name],
      );
      values[c.column_name] = e.enumlabel;
    } else if (c.data_type === 'jsonb' || c.data_type === 'json')
      values[c.column_name] = '{}';
    else values[c.column_name] = `x-${randomUUID().slice(0, 8)}`;
  }
  const names = Object.keys(values);
  const [row] = await q(
    `INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')})
     VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    Object.values(values),
  );
  return row.id as string;
}
