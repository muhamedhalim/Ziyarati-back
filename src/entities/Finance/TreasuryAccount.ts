import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { Branch } from '../SaaS-Core/Branch';

export const TREASURY_ACCOUNT_KINDS = [
  'CASH_BOX',
  'BANK',
  'GATEWAY_CLEARING',
] as const;
export type TreasuryAccountKind = (typeof TREASURY_ACCOUNT_KINDS)[number];

/**
 * Where the clinic's money is (spec 018, data-model §2.3): a branch cash box, a
 * bank account, or the system gateway-clearing account (captured online money
 * waiting for its payout). Never holds a full account number — `account_last4`
 * only. An account is archived only at a zero balance.
 */
@Index('UQ_treasury_accounts_cash_box', ['tenantId', 'branchId', 'currency'], {
  unique: true,
  where: `"kind" = 'CASH_BOX'`,
})
@Index('UQ_treasury_accounts_clearing', ['tenantId', 'currency'], {
  unique: true,
  where: `"kind" = 'GATEWAY_CLEARING'`,
})
@Index('UQ_treasury_accounts_default_bank', ['tenantId', 'currency'], {
  unique: true,
  where: `"kind" = 'BANK' AND "is_system" = true`,
})
@Index('IDX_treasury_accounts_tenant', ['tenantId', 'kind'])
@Check(
  'CHK_treasury_accounts_kind',
  `"kind" IN ('CASH_BOX','BANK','GATEWAY_CLEARING')`,
)
@Check(
  'CHK_treasury_accounts_branch',
  `("kind" = 'CASH_BOX' AND "branchId" IS NOT NULL) OR ("kind" = 'BANK') OR ("kind" = 'GATEWAY_CLEARING' AND "branchId" IS NULL)`,
)
@Check(
  'CHK_treasury_accounts_bank_fields',
  `"kind" = 'BANK' OR ("bank_name" IS NULL AND "account_last4" IS NULL)`,
)
@Entity('treasury_accounts')
export class TreasuryAccount {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_treasury_accounts_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'varchar', length: 16 })
  kind!: TreasuryAccountKind;

  /** Required for CASH_BOX, optional for BANK, NULL for the clearing account. */
  @Column({ type: 'uuid', name: 'branchId', nullable: true })
  branchId!: string | null;

  @ManyToOne(() => Branch, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'branchId',
    foreignKeyConstraintName: 'FK_treasury_accounts_branch',
  })
  branch?: Branch | null;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  @Column({ type: 'varchar', length: 120 })
  name!: string;

  @Column({ type: 'varchar', length: 120, name: 'bank_name', nullable: true })
  bankName!: string | null;

  /** Never a full account number or IBAN. */
  @Column({ type: 'char', length: 4, name: 'account_last4', nullable: true })
  accountLast4!: string | null;

  /** Clearing and auto-created cash boxes. */
  @Column({ type: 'boolean', name: 'is_system', default: false })
  isSystem!: boolean;

  @Column({ type: 'timestamptz', name: 'archived_at', nullable: true })
  archivedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}
