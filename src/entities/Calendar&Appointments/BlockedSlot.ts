import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  Index,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { Branch } from '../SaaS-Core/Branch';
import { StaffProfile } from '../Staff/StaffProfile';

@Entity('blocked_slots')
// Availability / assertBookable overlap check (AvailabilityPathIndexes1730191800000).
@Index('IDX_blocked_slots_tenant_end', ['tenant', 'end_time'])
export class BlockedSlot {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant)
  tenant!: Tenant;

  @ManyToOne(() => Branch, {
    nullable: true,
  })
  branch?: Branch;

  @ManyToOne(() => StaffProfile, {
    nullable: true,
  })
  staff?: StaffProfile;

  @Column({
    type: 'timestamptz',
  })
  start_time!: Date;

  @Column({
    type: 'timestamptz',
  })
  end_time!: Date;

  @Column({
    type: 'text',
    nullable: true,
  })
  reason?: string;

  @CreateDateColumn()
  created_at!: Date;
}