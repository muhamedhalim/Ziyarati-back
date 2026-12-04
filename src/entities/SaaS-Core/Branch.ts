import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  Index,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  Unique,
} from 'typeorm';
import { Tenant } from './Tenant';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

@Entity('branches')
@Unique('UQ_branches_id_tenant', ['id', 'tenant'])
@Index(['tenant'])
export class Branch {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, (t) => t.branches, { onDelete: 'CASCADE' })
  tenant!: Tenant;

  @Column()
  name!: string;

  @Column({ nullable: true })
  address?: string;

  @Column({ type: 'uuid', nullable: true })
  city_id?: string;

  /**
   * Map-picked point (WGS84). Both set or both null (DB CHECK). Null for
   * branches whose owner never picked a spot on the map.
   */
  @Column({
    type: 'numeric',
    precision: 10,
    scale: 7,
    nullable: true,
    transformer: decimalTransformer,
  })
  latitude?: number | null;

  @Column({
    type: 'numeric',
    precision: 10,
    scale: 7,
    nullable: true,
    transformer: decimalTransformer,
  })
  longitude?: number | null;

  /** District / neighbourhood, as detected from the map and editable by the owner. */
  @Column({ type: 'varchar', length: 150, nullable: true })
  district?: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  postal_code?: string | null;

  /** ISO 3166-1 alpha-2, upper case. */
  @Column({ type: 'varchar', length: 2, nullable: true })
  country_code?: string | null;

  @Column({ nullable: true })
  phone?: string;

  @Column({ nullable: true })
  whatsapp_phone?: string;

  /** IANA timezone (e.g. 'Asia/Riyadh'). Drives local working-hours/holiday eval. */
  @Column({ default: 'Asia/Riyadh' })
  timezone!: string;

  @Column({ default: true })
  is_active!: boolean;

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at!: Date;

  @DeleteDateColumn()
  deleted_at?: Date;
}
