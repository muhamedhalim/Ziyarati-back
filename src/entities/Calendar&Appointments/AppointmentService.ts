import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  Index,
} from 'typeorm';
import { Appointment } from './Appointment';
import { Service } from '../Services/Service';
import { Tenant } from '../SaaS-Core/Tenant';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

@Entity('appointment_services')
// (appointmentId) retired (audit R-07, migration 1730192400000): served by
// idx_appointment_services_appt (appointmentId, serviceId).
@Index(['service'])
export class AppointmentService {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Appointment, {
    onDelete: 'CASCADE',
  })
  appointment!: Appointment;

  @ManyToOne(() => Service)
  service!: Service;

  @ManyToOne(() => Tenant, { nullable: false })
  tenant!: Tenant;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  /** The EFFECTIVE price charged for this line at booking (offer price when one was active). */
  price!: number;

  /**
   * The service's ORIGINAL (base / branch) price at booking. NULL for rows
   * written before promotions existed — read those as `price`.
   */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  original_price?: number | null;

  @Column()
  duration_minutes!: number;

  @CreateDateColumn()
  created_at!: Date;
}
