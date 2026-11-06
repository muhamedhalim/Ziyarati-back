import {
  CreateDateColumn,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { Customer } from './Customer';
import { CustomerTag } from './CustomerTag';

@Entity('customer_tag_relations')
@Index(['customer', 'tag'], { unique: true })
// Leads with the tag: serves "customers holding tag X" (campaign audience) and the
// tag-delete cascade. Created CONCURRENTLY by migration 1730160100000.
@Index('IX_customer_tag_relations_tag', ['tag'])
export class CustomerTagRelation {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Customer, (customer) => customer.tags, {
    onDelete: 'CASCADE',
  })
  customer!: Customer;

  @ManyToOne(() => CustomerTag, (tag) => tag.customers, {
    onDelete: 'CASCADE',
  })
  tag!: CustomerTag;

  @CreateDateColumn()
  created_at!: Date;
}
