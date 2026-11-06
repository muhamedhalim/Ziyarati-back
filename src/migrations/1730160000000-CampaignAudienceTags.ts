import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Campaign audience filter by CRM tag.
 *
 * Adds two columns to `campaigns`:
 *  - `audience_tag_ids uuid[] NOT NULL DEFAULT '{}'` — the selected
 *    `customer_tags.id` values. The empty array is "no tag filter", so every
 *    existing campaign reads back with the behaviour it already had.
 *  - `audience_tag_match varchar(3) NOT NULL DEFAULT 'ANY'` — `ANY` (OR) or
 *    `ALL` (AND). Only consulted when `audience_tag_ids` is non-empty.
 *
 * Purely additive and metadata-only on Postgres 11+ (a constant default does
 * not rewrite the table). No data is backfilled and no tag data is duplicated.
 */
export class CampaignAudienceTags1730160000000 implements MigrationInterface {
  name = 'CampaignAudienceTags1730160000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "audience_tag_ids" uuid[] NOT NULL DEFAULT '{}'`,
    );
    await q.query(
      `ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "audience_tag_match" varchar(3) NOT NULL DEFAULT 'ANY'`,
    );
    await q.query(
      `ALTER TABLE "campaigns" DROP CONSTRAINT IF EXISTS "CHK_campaigns_audience_tag_match"`,
    );
    await q.query(
      `ALTER TABLE "campaigns" ADD CONSTRAINT "CHK_campaigns_audience_tag_match"
         CHECK ("audience_tag_match" IN ('ANY', 'ALL'))`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "campaigns" DROP CONSTRAINT IF EXISTS "CHK_campaigns_audience_tag_match"`,
    );
    await q.query(
      `ALTER TABLE "campaigns" DROP COLUMN IF EXISTS "audience_tag_match"`,
    );
    await q.query(
      `ALTER TABLE "campaigns" DROP COLUMN IF EXISTS "audience_tag_ids"`,
    );
  }
}
