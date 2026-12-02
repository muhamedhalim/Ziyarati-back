import {
  Entity,
  PrimaryGeneratedColumn,
  ManyToOne,
  JoinColumn,
  Unique,
  Index,
  CreateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { ServiceCategory } from '../Services/ServiceCategory';
import { StaffProfile } from './StaffProfile';

/**
 * Medical provider ↔ classification (`service_categories`, main or sub).
 * A link to a MAIN category covers all of its subcategories.
 *
 * `tenant` is denormalised, as on `StaffService`. In the migrated database both
 * `staff` and `category` are COMPOSITE foreign keys on `(id, tenantId)`, so a
 * link across two clinics is refused by Postgres itself (migration
 * 1730188200000); the single-column mapping here is what TypeORM needs to read
 * and write the rows.
 */
@Entity('staff_service_categories')
@Unique('UQ_staff_service_categories_staff_category', ['staff', 'category'])
@Index('IDX_staff_service_categories_category', ['category'])
@Index('IDX_staff_service_categories_tenant_staff', ['tenant', 'staff'])
export class StaffServiceCategory {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => StaffProfile, (staff) => staff.serviceCategories, {
    nullable: false,
    onDelete: 'CASCADE',
  })
  @JoinColumn({
    name: 'staffId',
    foreignKeyConstraintName: 'FK_staff_service_categories_staff',
  })
  staff!: StaffProfile;

  @ManyToOne(() => ServiceCategory, {
    nullable: false,
    onDelete: 'CASCADE',
  })
  @JoinColumn({
    name: 'categoryId',
    foreignKeyConstraintName: 'FK_staff_service_categories_category',
  })
  category!: ServiceCategory;

  @ManyToOne(() => Tenant, {
    nullable: false,
    onDelete: 'CASCADE',
  })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_staff_service_categories_tenant',
  })
  tenant!: Tenant;

  @CreateDateColumn()
  created_at!: Date;
}
