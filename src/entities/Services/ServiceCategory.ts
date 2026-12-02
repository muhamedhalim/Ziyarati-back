import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  OneToMany,
  JoinColumn,
  Index,
  Unique,
  CreateDateColumn,
  DeleteDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { Service } from './Service';

@Entity('service_categories')
@Index('IDX_service_categories_tenant_parent', ['tenant', 'parent_id'])
// Target of the composite (categoryId, tenantId) FK on `staff_service_categories`.
@Unique('UQ_service_categories_id_tenant', ['id', 'tenant'])
export class ServiceCategory {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, {
    nullable: false,
  })
  tenant!: Tenant;

  @Column()
  name!: string;

  /**
   * Optional parent: a NULL parent is a MAIN category, a set parent makes this
   * row a SUBCATEGORY. The tree is exactly two levels deep (a parent is always a
   * main category) and tenant-local — enforced in `ServiceCategoryService`, not
   * by the schema. Existing categories keep a NULL parent, i.e. stay main.
   */
  @ManyToOne(() => ServiceCategory, (category) => category.children, {
    nullable: true,
    onDelete: 'RESTRICT',
  })
  @JoinColumn({
    name: 'parentId',
    foreignKeyConstraintName: 'FK_service_categories_parent',
  })
  parent?: ServiceCategory | null;

  /** Scalar view of `parentId` (same column as {@link parent}) for filters/JSON. */
  @Column({ name: 'parentId', type: 'uuid', nullable: true })
  parent_id?: string | null;

  @OneToMany(() => ServiceCategory, (category) => category.parent)
  children?: ServiceCategory[];

  /** Display order inside its level (main categories, or one main's subs). */
  @Column({ type: 'int', default: 0 })
  sort_order!: number;

  @Column({
    type: 'text',
    nullable: true,
  })
  description?: string;

  @Column({
    default: true,
  })
  is_active!: boolean;

  @OneToMany(() => Service, (service) => service.category)
  services!: Service[];

  @CreateDateColumn()
  created_at!: Date;

  @DeleteDateColumn()
  deleted_at?: Date;
}
