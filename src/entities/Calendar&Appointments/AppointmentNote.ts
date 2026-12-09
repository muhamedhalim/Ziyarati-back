import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  Index,
} from 'typeorm';

import { Appointment } from './Appointment';
import { Tenant } from '../SaaS-Core/Tenant';
import { User } from '../Auth&RBAC/User';

@Entity('appointment_notes')
@Index('IDX_appointment_notes_appointment_created', ['appointment', 'created_at'])
export class AppointmentNote {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Appointment, {
    onDelete: 'CASCADE',
  })
  appointment!: Appointment;

  @ManyToOne(() => Tenant, { nullable: false })
  tenant!: Tenant;

  @ManyToOne(() => User, {
    nullable: true,
  })
  user?: User;

  @Column('text')
  content!: string;

  @CreateDateColumn()
  created_at!: Date;
}