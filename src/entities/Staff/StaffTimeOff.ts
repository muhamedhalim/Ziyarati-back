import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  Index,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { StaffProfile } from './StaffProfile';

@Entity('staff_time_off')
// Availability overlap check + list; covers the CASCADE FK (AvailabilityPathIndexes1730191800000).
@Index('IDX_staff_time_off_staff_start', ['staff', 'start_date'])
export class StaffTimeOff {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(
    () => StaffProfile,
    (staff) => staff.timeOffs,
    {
      onDelete: 'CASCADE',
    },
  )
  staff!: StaffProfile;

  @ManyToOne(() => Tenant)
  tenant!: Tenant;

  @Column({
    type: 'date',
  })
  start_date!: Date;

  @Column({
    type: 'date',
  })
  end_date!: Date;

  @Column({
    type: 'text',
    nullable: true,
  })
  reason?: string;

  @CreateDateColumn()
  created_at!: Date;
}