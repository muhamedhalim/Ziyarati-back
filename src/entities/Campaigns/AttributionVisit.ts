import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * One landing from a tracking link or utm tags (spec 022, T075). No IP, name or phone: the visitor
 * is a hash that changes every day, so a visit cannot be followed from one day to the next. Purged
 * after 13 months.
 */
@Entity('attribution_visits')
@Index('IDX_attribution_visits_tenant', ['tenant_id', 'visited_at'])
@Index('IDX_attribution_visits_visited', ['visited_at'])
export class AttributionVisit {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', nullable: true })
  link_id!: string | null;

  /** The clinic the visit was for: the link's, or the clinic named in the landing path. */
  @Column({ type: 'uuid', nullable: true })
  tenant_id!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  utm_source!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  utm_medium!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  utm_campaign!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  utm_content!: string | null;

  /** A relative marketplace path, never a full URL. */
  @Column({ type: 'varchar', length: 300 })
  landing_path!: string;

  @Column({ type: 'varchar', length: 64 })
  visitor_hash!: string;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  visited_at!: Date;
}
