import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Repository } from 'typeorm';

import {
  ContactLead,
  type ContactLeadSubject,
} from '../../entities/Sales/ContactLead';
import {
  CONTACT_LEAD_EVENT,
  ContactLeadHandledEvent,
  ContactLeadReceivedEvent,
} from '../../events/contact-lead.events';
import { EmailService } from '../email/email.service';
import { SubmitContactDto } from './dto/submit-contact.dto';
import { CONTACT_DUPLICATE_WINDOW_MS } from './public-contact.constants';

@Injectable()
export class ContactLeadService {
  private readonly logger = new Logger(ContactLeadService.name);

  constructor(
    @InjectRepository(ContactLead)
    private readonly leads: Repository<ContactLead>,
    private readonly email: EmailService,
    private readonly config: ConfigService,
    private readonly emitter: EventEmitter2,
  ) {}

  /**
   * Stores the enquiry, then (best effort) tells the platform. The row is the source of truth: a
   * failed SAVE is logged and rethrown so the controller answers 5xx and the visitor is never told
   * "received" for a message that was not stored; a failed NOTIFICATION never loses the lead and
   * never fails the submit.
   */
  async submit(dto: SubmitContactDto): Promise<void> {
    let lead: ContactLead | null;
    try {
      lead = await this.storeUnlessDuplicate(dto);
    } catch (err) {
      this.logger.error(
        `Contact enquiry could NOT be stored (subject=${dto.subject}, locale=${dto.locale ?? 'en'}): ${(err as Error)?.message}`,
        (err as Error)?.stack,
      );
      throw err;
    }
    if (!lead) return;

    // In-app notification to customer service + super admin (the internal catalog owns recipients).
    // `emit` never throws on a listener failure, but a synchronous emitter error must still not
    // reach the visitor: the lead is already stored.
    try {
      await this.emitter.emitAsync(
        CONTACT_LEAD_EVENT.RECEIVED,
        new ContactLeadReceivedEvent(
          lead.id,
          lead.full_name,
          lead.subject,
          lead.facility_name ?? null,
          lead.message,
        ),
      );
    } catch (err) {
      this.logger.error(
        `Contact lead ${lead.id} stored but the in-app notification failed: ${(err as Error)?.message}`,
      );
    }

    try {
      await this.notify(lead);
    } catch (err) {
      this.logger.error(
        `Contact lead ${lead.id} stored but the notification email failed: ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * A double-click or a retry after a flaky network must not create two leads, notifications or
   * emails. The lock makes "check, then insert" one step: without it, requests arriving at the same
   * instant all count zero and all insert. It is held only for this transaction and only blocks an
   * identical sender + message. Resolves to `null` for a duplicate.
   */
  private storeUnlessDuplicate(
    dto: SubmitContactDto,
  ): Promise<ContactLead | null> {
    return this.leads.manager.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `contact-lead:${dto.email}:${dto.message}`,
      ]);
      const leads = manager.getRepository(ContactLead);
      const duplicate = await leads.count({
        where: {
          email: dto.email,
          message: dto.message,
          created_at: MoreThan(
            new Date(Date.now() - CONTACT_DUPLICATE_WINDOW_MS),
          ),
        },
      });
      if (duplicate > 0) return null;

      return leads.save(
        leads.create({
          full_name: dto.fullName,
          email: dto.email,
          phone: dto.phone ?? null,
          facility_name: dto.facilityName ?? null,
          subject: dto.subject,
          message: dto.message,
          locale: dto.locale ?? 'en',
        }),
      );
    });
  }

  private async notify(lead: ContactLead): Promise<void> {
    const to = (this.config.get<string>('CONTACT_LEADS_TO') ?? '')
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean);
    if (to.length === 0) {
      this.logger.warn(
        `Contact lead ${lead.id} stored but CONTACT_LEADS_TO is not set, so nobody was emailed`,
      );
      return;
    }
    const lines = [
      `From: ${lead.full_name} <${lead.email}>`,
      lead.phone ? `Phone: ${lead.phone}` : null,
      lead.facility_name ? `Facility: ${lead.facility_name}` : null,
      `Language: ${lead.locale}`,
      '',
      lead.message,
    ].filter((l): l is string => l !== null);
    await this.email.send({
      to,
      template: 'generic',
      locale: 'en',
      replyTo: lead.email,
      idempotencyKey: `contact-lead:${lead.id}`,
      variables: {
        title: `New website enquiry (${lead.subject})`,
        message: lines.join('\n'),
      },
    });
  }

  list(params: {
    status?: 'new' | 'handled';
    subject?: ContactLeadSubject;
    page: number;
    limit: number;
  }) {
    return this.leads
      .findAndCount({
        where: {
          ...(params.status ? { status: params.status } : {}),
          ...(params.subject ? { subject: params.subject } : {}),
        },
        order: { created_at: 'DESC' },
        skip: (params.page - 1) * params.limit,
        take: params.limit,
      })
      .then(([data, total]) => ({
        data,
        total,
        page: params.page,
        limit: params.limit,
      }));
  }

  findOne(id: string): Promise<ContactLead | null> {
    return this.leads.findOne({ where: { id } });
  }

  async markHandled(id: string, actorUserId: string): Promise<boolean> {
    const res = await this.leads.update({ id }, { status: 'handled' });
    if (!res.affected) return false;
    // Awaited so the actor's unread count is already correct when the response arrives.
    try {
      await this.emitter.emitAsync(
        CONTACT_LEAD_EVENT.HANDLED,
        new ContactLeadHandledEvent(id, actorUserId),
      );
    } catch (err) {
      this.logger.error(
        `Contact lead ${id} marked handled but its notification was not read: ${(err as Error)?.message}`,
      );
    }
    return true;
  }
}
