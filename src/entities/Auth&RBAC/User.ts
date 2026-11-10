import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  OneToMany,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { UserRole } from '../Auth&RBAC/UserRole';
import { RefreshToken } from '../Auth&RBAC/RefreshToken';

/**
 * D7 — email uniqueness is GLOBAL across every live user (any tenant,
 * platform included), enforced by the partial unique index
 * `uq_user_email_global` (GlobalUserEmailUniqueness migration) on
 * `(email) WHERE deleted_at IS NULL AND email IS NOT NULL`, NOT by a
 * `@Unique` decorator here — TypeORM can't express a partial/filtered unique
 * constraint declaratively, and a `synchronize` run must not try to recreate
 * the old tenant-scoped `(tenant, email)` constraint this migration drops.
 */
@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: true })
  tenant?: Tenant;

  @Column({ nullable: true })
  email?: string;

  @Column({ nullable: true })
  phone?: string;

  // Never included in a default SELECT (`findOne`/`find` without an explicit
  // `select` naming it) — callers that legitimately need it for a bcrypt
  // compare must opt in explicitly (see AuthService.validateCredentials /
  // changePassword). Prevents it leaking into any response that serializes a
  // loaded User, directly or via a relation (e.g. HandoverRequest.assigned_to).
  @Column({ nullable: true, select: false })
  password_hash?: string;

  @Column({ nullable: true })
  full_name?: string;

  @Column({ type: 'text', nullable: true })
  avatar_url?: string;

  @Column({ default: true })
  is_active!: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  last_login_at?: Date;

  // T-202: true while the account still holds a temporary credential. Enforced by
  // PasswordChangeGuard; cleared by a password change or reset.
  @Column({ type: 'boolean', default: false })
  must_change_password!: boolean;

  // M-08 (CAP-I18N) — NULL means "no explicit choice; fall back to the AD-09
  // detection rule (URL segment -> cookie -> Accept-Language -> default)",
  // never backfilled to a guess. Read by backend-generated content (emails,
  // notifications, reports) to honor the recipient's locale (FR-H014).
  @Column({ type: 'varchar', length: 10, nullable: true })
  preferred_locale?: string;

  @OneToMany(() => UserRole, (userRole) => userRole.user)
  userRoles!: UserRole[];

  @OneToMany(() => RefreshToken, (token) => token.user)
  refreshTokens!: RefreshToken[];

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at?: Date;

  @DeleteDateColumn()
  deleted_at?: Date;
}
