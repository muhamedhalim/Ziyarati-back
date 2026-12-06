import type { TaxTreatment } from '../../modules/payments/invoice-tax';
import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  OneToMany,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  Index,
  Unique,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { ServiceCategory } from './ServiceCategory';
import { ServicePrice } from './ServicePrice';
import { ServiceResource } from './ServiceResource';
import { Specialty } from '../System&Lookup/Specialty';

export enum PricingType {
  FIXED = 'FIXED',
  VARIABLE = 'VARIABLE',
}

@Entity('services')
@Index(['tenant', 'is_active'])
@Unique('UQ_services_tenant_public_slug', ['tenant', 'public_slug'])
// Live (not soft-deleted) names are unique per clinic — see migration 1730160400000.
@Index('UQ_services_tenant_name', ['tenant', 'name'], {
  unique: true,
  where: '"deleted_at" IS NULL',
})
export class Service {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, {
    nullable: false,
  })
  tenant!: Tenant;

  /**
   * Marketplace BE-4 (T065) — stable clinic-scoped slug for the
   * `/clinics/[clinicSlug]/services/[serviceSlug]` route. Per-tenant unique
   * (not global) because the detail URL is already clinic-scoped. Assigned
   * once by `ServiceService.create()` or the backfill migration; a later
   * name change does NOT repoint it.
   */
  @Column({ type: 'varchar', length: 160 })
  public_slug!: string;

  @ManyToOne(() => ServiceCategory, (category) => category.services, {
    nullable: true,
  })
  category?: ServiceCategory;

  @Column()
  name!: string;

  @Column({
    type: 'text',
    nullable: true,
  })
  description?: string;

  @Column()
  duration_minutes!: number;

  /** Marketplace BE-1: which specialty this service belongs to (at most one). Nullable so unclassified services keep working. */
  @ManyToOne(() => Specialty, {
    nullable: true,
    onDelete: 'SET NULL',
  })
  @Index()
  specialty?: Specialty | null;

  @Column({
    type: 'enum',
    enum: PricingType,
    default: PricingType.FIXED,
  })
  pricing_type!: PricingType;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
  })
  base_price?: number;

  /**
   * Optional time-boxed offer price. `base_price` stays the official ORIGINAL
   * price and is never changed by a promotion; the price that applies at a
   * given instant is derived by `resolveEffectivePrice` (services/service-pricing.ts)
   * from these three columns, so a promotion starts and ends exactly on time
   * whether or not any job ran. All-or-nothing and `0 < promo < base`,
   * `ends > starts` are enforced by `CK_services_promotion_valid`.
   * Serialised as a string at runtime, like `base_price`.
   */
  @Column({ type: 'decimal', precision: 14, scale: 2, nullable: true })
  promo_price?: number | null;

  /** Promotion window start (inclusive), a UTC instant. */
  @Column({ type: 'timestamptz', nullable: true })
  promo_starts_at?: Date | null;

  /** Promotion window end (exclusive), a UTC instant. */
  @Column({ type: 'timestamptz', nullable: true })
  promo_ends_at?: Date | null;

  /** Claim marker of the promotion-boundary sweep (side effects only). Reset when the window changes. */
  @Column({ type: 'timestamptz', nullable: true, select: false })
  promo_ended_processed_at?: Date | null;

  /** VAT treatment (spec 021). Read only while the clinic's VAT invoicing is on. */
  @Column({ type: 'varchar', length: 24, default: 'STANDARD' })
  tax_treatment!: TaxTreatment;

  @Column({
    default: true,
  })
  is_active!: boolean;

  /** Spec 022 (T072) — remind patients to come back for this service. Needs `recall_interval_days`. */
  @Column({ type: 'boolean', default: false })
  recall_enabled!: boolean;

  /** Days after a completed visit that the reminder is due (7..730); null while recalls are off. */
  @Column({ type: 'int', nullable: true })
  recall_interval_days?: number | null;

  @OneToMany(() => ServicePrice, (price) => price.service)
  prices!: ServicePrice[];

  @OneToMany(() => ServiceResource, (resource) => resource.service)
  resources!: ServiceResource[];

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at?: Date;

  @DeleteDateColumn()
  deleted_at?: Date;
}
