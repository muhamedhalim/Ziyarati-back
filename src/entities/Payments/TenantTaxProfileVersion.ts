import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

/**
 * One saved state of a clinic's tax identity (spec 021). Append-only: an issued invoice points at
 * the version it was issued under, so rows are never updated (a trigger enforces it).
 */
@Entity('tenant_tax_profile_versions')
@Unique('UQ_tax_profile_versions_id_tenant', ['id', 'tenantId'])
@Index('IDX_tax_profile_versions_tenant', ['tenantId', 'created_at'])
export class TenantTaxProfileVersion {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  tenantId!: string;

  @Column({ type: 'boolean' })
  vat_registered!: boolean;

  @Column({ type: 'varchar', length: 15, nullable: true })
  vat_number!: string | null;

  /** 'YYYY-MM-DD'. Invoices issued before it carry no VAT figures. */
  @Column({ type: 'date', nullable: true })
  vat_effective_from!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  legal_name_ar!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  legal_name_en!: string | null;

  @Column({ type: 'varchar', length: 10, nullable: true })
  cr_number!: string | null;

  @Column({ type: 'varchar', length: 4, nullable: true })
  building_number!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  street!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  additional_street!: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  district!: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  city!: string | null;

  @Column({ type: 'varchar', length: 5, nullable: true })
  postal_code!: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  province!: string | null;

  @Column({ type: 'char', length: 2, default: 'SA' })
  country_code!: string;

  @Column({ type: 'varchar', length: 100, nullable: true })
  business_category!: string | null;

  @Column({ type: 'uuid', nullable: true })
  created_by_user_id!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
