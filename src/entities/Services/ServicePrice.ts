import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  Unique,
  CreateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { Branch } from '../SaaS-Core/Branch';
import { Service } from './Service';

/**
 * "This service is offered at this branch" — the service↔branch link read by
 * `services/branch-catalog.ts`. A service with no active row is offered at every
 * branch. `price` NULL means the service's own price (and offers) apply there; a
 * value is that branch's own price.
 */
@Entity('service_prices')
@Unique(['service', 'branch'])
export class ServicePrice {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(
    () => Service,
    (service) => service.prices,
    {
      onDelete: 'CASCADE',
    },
  )
  service!: Service;

  @ManyToOne(() => Branch)
  branch!: Branch;

  @ManyToOne(() => Tenant)
  tenant!: Tenant;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
  })
  price?: number | null;

  @Column({
    default: true,
  })
  is_active!: boolean;

  @CreateDateColumn()
  created_at!: Date;
}