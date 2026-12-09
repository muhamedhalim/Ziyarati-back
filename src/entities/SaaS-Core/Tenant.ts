import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  OneToOne,
  OneToMany,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
} from 'typeorm';

import { TenantSetting } from '../SaaS-Core/TenantSetting';
import { Branch } from './Branch';
import { Subscription } from './Subscription';
import { TenantVerificationDocument } from './TenantVerificationDocument';
import { TenantApprovalEvent } from './TenantApprovalEvent';
import { FeatureFlag } from './FeatureFlag';
import { TenantApprovalStatus } from '../enums';

@Entity('tenants')
// slug uniqueness is the UNIQUE constraint from `@Column({ unique: true })`
// below. The duplicate unique `@Index(['slug'])` was removed (indexing audit
// R-02, migration TenantsSlugDuplicateUnique1730192000000).
export class Tenant {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column()
  name!: string;

  @Column({ unique: true })
  slug!: string;

  // Explicit type is REQUIRED: `string | null` makes TypeScript emit
  // `design:type` = Object, which TypeORM cannot map and which aborts
  // DataSource.initialize() (and so every migration run). Matches the
  // baseline `character varying` column.
  @Column({ type: 'varchar', nullable: true })
  logo_url?: string | null;

  @Column({ nullable: true })
  commercial_registration_number?: string;

  @Column({ nullable: true })
  legal_name?: string;

@Column({ unique: true })
  contact_email?: string;

  @Column({ nullable: true })
  contact_phone?: string;

  @Column({ type: 'smallint', nullable: true })
  country_id?: number;

  // GAP-06: KSA defaults (see tenant-locale.defaults.ts). Existing rows keep
  // whatever they hold; migration 1730181000000 moves only the column defaults.
  @Column({ default: 'SAR' })
  default_currency!: string;

  @Column({ default: 'Asia/Riyadh' })
  default_timezone!: string;

  @Column({
    type: 'enum',
    enum: TenantApprovalStatus,
    default: TenantApprovalStatus.PENDING_VERIFICATION,
  })
  approval_status!: TenantApprovalStatus;

  @Column({ default: false })
  is_active!: boolean;

  /**
   * The clinic's own free-trial window — the ONE automatic trial every clinic
   * receives at its FIRST platform approval, in FREE and PAID mode alike:
   * free access until `trial_ends_at`, and a switch of the platform to PAID
   * cannot cut it short. Written ONCE (`TenantTrialService.startOnFirstApproval`,
   * or the TenantTrialWindow migration's backfill) and never moved: a mode
   * switch, a re-approval or a later change to `billing.trial_duration_days`
   * cannot reset, extend or shorten it. NULL = not approved yet, or a legacy
   * clinic. Distinct from a `subscriptions` row in status TRIAL, which is a
   * trial OF A PLAN started from /app/billing.
   *
   * `select: false`: these are internal billing state, read and written ONLY by
   * `TenantTrialService` through raw SQL. Without it every route that returns a
   * raw `Tenant` entity (`GET /tenants/me`, `GET /tenants/:id`, the platform
   * list, approval transitions) would silently grow two fields — an unintended
   * change to the pinned tenant response contract. The owner-facing view of the
   * window is `GET /subscriptions/trial-eligibility` (`trialEndsAt`).
   */
  @Column({ type: 'timestamptz', nullable: true, select: false })
  trial_started_at?: Date | null;

  @Column({ type: 'timestamptz', nullable: true, select: false })
  trial_ends_at?: Date | null;

  @OneToOne(() => TenantSetting, (s) => s.tenant)
  settings!: TenantSetting;

  @OneToMany(() => Branch, (b) => b.tenant)
  branches!: Branch[];

  @OneToMany(() => Subscription, (s) => s.tenant)
  subscriptions!: Subscription[];

  @OneToMany(() => TenantVerificationDocument, (d) => d.tenant)
  verificationDocuments!: TenantVerificationDocument[];

  @OneToMany(() => TenantApprovalEvent, (e) => e.tenant)
  approvalEvents!: TenantApprovalEvent[];

  @OneToMany(() => FeatureFlag, (f) => f.tenant)
  featureFlags!: FeatureFlag[];

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at!: Date;

  @DeleteDateColumn()
  deleted_at!: Date;
}