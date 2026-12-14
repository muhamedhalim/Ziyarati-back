import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';

import {
  InvoiceSettlementService,
  type SettleEvidence,
} from './invoice-settlement.service';
import { PlanFitService } from './plan-fit.service';
import { PaymentMethodService } from './payment-method.service';
import { AccessControlService } from './access-control.service';
import { computeNextPeriodEnd } from './subscription-period.util';
import { quoteCycleChangeCredit } from './upgrade-proration';
import { EmailService } from '../email/email.service';
import { RECONCILIATION_KIND } from '../payments/payments.constants';
import { ReconciliationExceptionService } from '../payments/reconciliation/reconciliation-exception.service';
import {
  PLATFORM_ADMIN_AUDIT_ACTION,
  PlatformAdminAuditService,
} from '../platform/platform-admin-audit.service';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { SubscriptionInvoice } from '../../entities/SaaS-Core/SubscriptionInvoice';
import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import {
  BillingCycle,
  InvoiceStatus,
  SubscriptionInvoiceKind,
  SubscriptionStatus,
} from '../../entities/enums';
import {
  SubscriptionActivatedEvent,
  SubscriptionPlanChangedEvent,
  SubscriptionReactivatedEvent,
} from '../../events/subscription.events';
import {
  createMockDataSource,
  createMockEntityManager,
  createMockRepository,
  MockDataSource,
  MockEntityManager,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 'tenant-1';
const PLAN_A = {
  id: 'plan-a',
  name: 'Basic',
  price: '100.00',
  billing_cycle: BillingCycle.MONTHLY,
};
const PLAN_B = {
  id: 'plan-b',
  name: 'Pro',
  price: '300.00',
  billing_cycle: BillingCycle.MONTHLY,
};
const PLAN_YEARLY = {
  id: 'plan-y',
  name: 'Yearly',
  price: '900.00',
  billing_cycle: BillingCycle.YEARLY,
};

/** A CUSTOM "every 6 months" plan (Silver/Gold-style tiers are just more rows like this). */
const PLAN_6M = {
  id: 'plan-6m',
  name: 'Six months',
  price: '540.00',
  billing_cycle: BillingCycle.CUSTOM,
  custom_cycle_value: 6,
  custom_cycle_unit: 'MONTH',
};

const evidence = (over: Partial<SettleEvidence> = {}): SettleEvidence => ({
  source: 'webhook',
  provider: 'tap',
  reference: 'chg_1',
  webhookEventId: 'tap:chg_1:CAPTURED',
  capturedMinorUnits: 10000,
  capturedCurrency: 'SAR',
  ...over,
});

describe('InvoiceSettlementService', () => {
  let service: InvoiceSettlementService;
  let invoiceRepo: MockRepository;
  let subRepo: MockRepository;
  let planRepo: MockRepository;
  let tenants: MockRepository;
  let plans: MockRepository;
  let manager: MockEntityManager;
  let dataSource: MockDataSource;
  let methods: { upsertDefault: jest.Mock };
  let access: { invalidate: jest.Mock };
  let emitter: { emit: jest.Mock };
  let audit: { record: jest.Mock };
  let email: { sendInvoice: jest.Mock };
  let exceptions: { raiseQuietly: jest.Mock };
  let planFit: { exceeded: jest.Mock };

  const invoice = (over: Record<string, unknown> = {}) => ({
    id: 'inv-1',
    tenant_id: TENANT,
    subscription_id: 'sub-1',
    amount: '100.00',
    currency: 'SAR',
    status: InvoiceStatus.OPEN,
    kind: SubscriptionInvoiceKind.INITIAL as string | null,
    target_plan_id: 'plan-a' as string | null,
    period_start: new Date('2026-10-01T00:00:00.000Z'),
    period_end: new Date('2026-11-01T00:00:00.000Z'),
    webhook_event_id: null as string | null,
    provider_reference: null as string | null,
    payment_method_id: null as string | null,
    charge_started_at: new Date() as Date | null,
    checkout_started_at: new Date() as Date | null,
    next_retry_at: null as Date | null,
    failure_reason: 'earlier decline' as string | null,
    failure_class: 'X' as string | null,
    paid_at: undefined as Date | undefined,
    ...over,
  });

  const subscription = (over: Record<string, unknown> = {}) => ({
    id: 'sub-1',
    status: SubscriptionStatus.PENDING_PAYMENT,
    plan: PLAN_A,
    pending_plan: null as unknown,
    auto_renew: true,
    starts_at: new Date('2026-09-01T00:00:00.000Z'),
    ends_at: new Date('2026-10-01T00:00:00.000Z'),
    grace_started_at: new Date('2026-10-02T00:00:00.000Z') as Date | null,
    grace_expired_at: null as Date | null,
    ...over,
  });

  /** Programs the invoice + subscription the transaction will see. */
  const arrange = (
    inv: ReturnType<typeof invoice> | null,
    sub: ReturnType<typeof subscription> | null = null,
  ) => {
    invoiceRepo.findOne.mockResolvedValue(inv);
    // The locked read and the later read WITH relations are the same live object,
    // so the service's mutations are observable on `sub`.
    subRepo.findOne.mockImplementation(async () => sub);
    return { inv, sub };
  };

  beforeEach(async () => {
    invoiceRepo = createMockRepository();
    subRepo = createMockRepository();
    planRepo = createMockRepository();
    tenants = createMockRepository();
    plans = createMockRepository();
    manager = createMockEntityManager(
      new Map<unknown, MockRepository>([
        [SubscriptionInvoice, invoiceRepo],
        [Subscription, subRepo],
        [SubscriptionPlan, planRepo],
      ]),
    );
    dataSource = createMockDataSource(manager);
    methods = {
      upsertDefault: jest.fn().mockResolvedValue({ id: 'pm-1' }),
    };
    access = { invalidate: jest.fn() };
    emitter = { emit: jest.fn() };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    email = { sendInvoice: jest.fn() };
    exceptions = { raiseQuietly: jest.fn().mockResolvedValue(undefined) };
    planFit = { exceeded: jest.fn().mockResolvedValue([]) };
    tenants.findOne.mockResolvedValue({
      id: TENANT,
      contact_email: 'owner@clinic.test',
    });
    plans.findOne.mockResolvedValue(PLAN_A);

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        InvoiceSettlementService,
        { provide: getRepositoryToken(Tenant), useValue: tenants },
        { provide: getRepositoryToken(SubscriptionPlan), useValue: plans },
        { provide: DataSource, useValue: dataSource },
        { provide: PaymentMethodService, useValue: methods },
        { provide: AccessControlService, useValue: access },
        { provide: EventEmitter2, useValue: emitter },
        { provide: PlatformAdminAuditService, useValue: audit },
        { provide: EmailService, useValue: email },
        { provide: ReconciliationExceptionService, useValue: exceptions },
        { provide: PlanFitService, useValue: planFit },
      ],
    }).compile();
    service = moduleRef.get(InvoiceSettlementService);
  });

  afterEach(() => jest.clearAllMocks());

  const emitted = (EventClass: { eventName: string }) =>
    emitter.emit.mock.calls.filter(([name]) => name === EventClass.eventName);

  // ───────────────────────────── guards ───────────────────────────── //

  describe('locking', () => {
    it('locks the INVOICE and the SUBSCRIPTION rows alone — never a relation under FOR UPDATE (Postgres rejects the outer join)', async () => {
      const { inv, sub } = arrange(invoice(), subscription());
      await service.settleInvoicePaid(inv!.id, evidence());

      const lockedReads = (repo: MockRepository) =>
        repo.findOne.mock.calls.map(([o]) => o).filter((o: any) => o?.lock);
      for (const repo of [invoiceRepo, subRepo]) {
        const locked = lockedReads(repo);
        expect(locked.length).toBeGreaterThan(0);
        for (const o of locked) {
          expect(o.lock).toEqual({ mode: 'pessimistic_write' });
          expect(o.relations).toBeUndefined();
        }
      }
      // relations are read separately, unlocked
      const relationReads = subRepo.findOne.mock.calls
        .map(([o]) => o)
        .filter((o: any) => o?.relations);
      expect(relationReads).toHaveLength(1);
      expect(relationReads[0].lock).toBeUndefined();
      expect(relationReads[0].relations).toEqual({
        plan: true,
        pending_plan: true,
      });
      expect(sub).toBeDefined();
    });

    it('runs in ONE transaction', async () => {
      arrange(invoice(), subscription());
      await service.settleInvoicePaid('inv-1', evidence());
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('what is NOT booked', () => {
    it('an unknown invoice is rejected', async () => {
      arrange(null);
      const res = await service.settleInvoicePaid('nope', evidence());
      expect(res).toEqual({
        outcome: 'rejected',
        reason: 'invoice_not_found',
        invoice: null,
      });
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('an invoice that is already PAID is returned untouched (idempotent) — no lifecycle, no events, no e-mail', async () => {
      const inv = invoice({
        status: InvoiceStatus.PAID,
        provider_reference: 'chg_1',
      });
      arrange(inv, subscription());
      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ webhookEventId: null }),
      );
      expect(res.outcome).toBe('already_paid');
      expect(subRepo.save).not.toHaveBeenCalled();
      expect(invoiceRepo.save).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(email.sendInvoice).not.toHaveBeenCalled();
      expect(access.invalidate).not.toHaveBeenCalled();
    });

    it('the SAME webhook delivery again is recognised by its dedupe key and does nothing', async () => {
      const inv = invoice({ webhook_event_id: 'tap:chg_1:CAPTURED' });
      arrange(inv, subscription());
      const res = await service.settleInvoicePaid('inv-1', evidence());
      expect(res.outcome).toBe('already_paid');
      expect(inv.status).toBe(InvoiceStatus.OPEN);
      expect(invoiceRepo.save).not.toHaveBeenCalled();
    });

    it('a SECOND capture for an already-paid invoice raises a duplicate-capture ALERT (nothing is auto-refunded)', async () => {
      const inv = invoice({
        status: InvoiceStatus.PAID,
        provider_reference: 'chg_FIRST',
      });
      arrange(inv, subscription());
      const err = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation();
      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ reference: 'chg_SECOND' }),
      );
      expect(res.outcome).toBe('already_paid');
      expect(err).toHaveBeenCalledWith(
        expect.stringContaining('ALERT: duplicate capture'),
      );
      expect(err).toHaveBeenCalledWith(expect.stringContaining('chg_SECOND'));
    });

    it('the same capture seen twice (return page + webhook) is NOT a duplicate-capture alert', async () => {
      const inv = invoice({
        status: InvoiceStatus.PAID,
        provider_reference: 'chg_1',
      });
      arrange(inv, subscription());
      const err = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation();
      await service.settleInvoicePaid(
        'inv-1',
        evidence({ webhookEventId: null }),
      );
      expect(err).not.toHaveBeenCalled();
    });

    it('remembers a webhook delivery on an already-paid invoice so a replay short-circuits', async () => {
      const inv = invoice({
        status: InvoiceStatus.PAID,
        provider_reference: 'chg_1',
      });
      arrange(inv, subscription());
      await service.settleInvoicePaid(
        'inv-1',
        evidence({ webhookEventId: 'tap:chg_1:CAPTURED' }),
      );
      expect(inv.webhook_event_id).toBe('tap:chg_1:CAPTURED');
      expect(invoiceRepo.save).toHaveBeenCalledWith(inv);
    });

    it.each([InvoiceStatus.VOID, InvoiceStatus.REFUNDED])(
      'a payment captured for a %s invoice is NOT booked: rejected, ALERT, and no subscription change',
      async (status) => {
        const inv = invoice({ status });
        const { sub } = arrange(inv, subscription());
        const err = jest
          .spyOn((service as any).logger, 'error')
          .mockImplementation();

        const res = await service.settleInvoicePaid('inv-1', evidence());

        expect(res.outcome).toBe('rejected');
        expect(res.reason).toBe(`invoice_${status.toLowerCase()}`);
        expect(err).toHaveBeenCalledWith(expect.stringContaining('ALERT'));
        expect(inv.status).toBe(status); // never resurrected
        expect(subRepo.save).not.toHaveBeenCalled();
        expect(sub!.status).toBe(SubscriptionStatus.PENDING_PAYMENT);
      },
    );

    it('a captured amount that differs from the invoice is NOT booked (anti-tampering) and nothing changes', async () => {
      const inv = invoice();
      arrange(inv, subscription());
      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedMinorUnits: 1 }),
      );
      expect(res).toMatchObject({
        outcome: 'rejected',
        reason: 'amount_mismatch',
      });
      expect(inv.status).toBe(InvoiceStatus.OPEN);
      expect(invoiceRepo.save).not.toHaveBeenCalled();
      expect(subRepo.save).not.toHaveBeenCalled();
    });

    it('a captured currency that differs is NOT booked', async () => {
      arrange(invoice(), subscription());
      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedCurrency: 'USD' }),
      );
      expect(res.reason).toBe('amount_mismatch');
    });

    it('currency is compared case-insensitively, and an absent figure skips only that check', async () => {
      arrange(invoice(), subscription());
      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedCurrency: 'sar', capturedMinorUnits: undefined }),
      );
      expect(res.outcome).toBe('settled');
    });

    describe('amountRequired (a real gateway) fails closed', () => {
      it.each([
        ['no captured amount', { capturedMinorUnits: undefined }],
        ['no captured currency', { capturedCurrency: undefined }],
        [
          'neither',
          { capturedMinorUnits: undefined, capturedCurrency: undefined },
        ],
      ])('%s: NOT booked, with an ALERT', async (_l, over) => {
        const inv = invoice();
        arrange(inv, subscription());
        const err = jest
          .spyOn((service as any).logger, 'error')
          .mockImplementation(() => undefined);

        const res = await service.settleInvoicePaid(
          'inv-1',
          evidence({ amountRequired: true, ...over }),
        );

        expect(res).toMatchObject({
          outcome: 'rejected',
          reason: 'amount_mismatch',
        });
        expect(inv.status).toBe(InvoiceStatus.OPEN);
        expect(invoiceRepo.save).not.toHaveBeenCalled();
        expect(subRepo.save).not.toHaveBeenCalled();
        expect(err).toHaveBeenCalledWith(
          expect.stringMatching(
            /^ALERT: invoice inv-1: tap captured no captured/,
          ),
        );
      });

      it('a complete, matching capture is booked as before', async () => {
        arrange(invoice(), subscription());
        const res = await service.settleInvoicePaid(
          'inv-1',
          evidence({ amountRequired: true }),
        );
        expect(res.outcome).toBe('settled');
      });

      it('a wrong amount is still refused when required', async () => {
        arrange(invoice(), subscription());
        const res = await service.settleInvoicePaid(
          'inv-1',
          evidence({ amountRequired: true, capturedMinorUnits: 1 }),
        );
        expect(res.reason).toBe('amount_mismatch');
      });
    });

    it.each([InvoiceStatus.DRAFT, InvoiceStatus.UNCOLLECTIBLE])(
      'a %s invoice is still payable',
      async (status) => {
        arrange(invoice({ status }), subscription());
        expect(
          (await service.settleInvoicePaid('inv-1', evidence())).outcome,
        ).toBe('settled');
      },
    );
  });

  // ───────────────────────────── the invoice itself ───────────────────────── //

  // FIN-S2 — captured money that is NOT booked as it arrives is a durable
  // reconciliation exception, not just a log line.
  describe('captured-but-not-booked money is recorded in the reconciliation queue', () => {
    beforeEach(() => {
      jest.spyOn((service as any).logger, 'error').mockImplementation();
    });

    it.each([InvoiceStatus.VOID, InvoiceStatus.REFUNDED])(
      'a capture on a %s invoice raises STATUS_MISMATCH keyed by the charge id',
      async (status) => {
        arrange(invoice({ status }), subscription());
        await service.settleInvoicePaid('inv-1', evidence());
        expect(exceptions.raiseQuietly).toHaveBeenCalledTimes(1);
        expect(exceptions.raiseQuietly).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: RECONCILIATION_KIND.STATUS_MISMATCH,
            provider: 'tap',
            objectId: 'chg_1',
            tenantId: TENANT,
            details: expect.objectContaining({
              subscriptionInvoiceId: 'inv-1',
              invoiceStatus: status,
              reason: `invoice_${status.toLowerCase()}`,
            }),
          }),
        );
      },
    );

    it('an amount/currency mismatch raises AMOUNT_MISMATCH with expected and captured figures', async () => {
      arrange(invoice(), subscription());
      await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedMinorUnits: 1 }),
      );
      expect(exceptions.raiseQuietly).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: RECONCILIATION_KIND.AMOUNT_MISMATCH,
          objectId: 'chg_1',
          details: expect.objectContaining({
            expectedAmount: '100.00',
            expectedCurrency: 'SAR',
            capturedMinorUnits: 1,
          }),
        }),
      );
    });

    it('a SECOND charge on an already-paid invoice raises DUPLICATE_CAPTURE on the second charge id', async () => {
      arrange(
        invoice({
          status: InvoiceStatus.PAID,
          provider_reference: 'chg_FIRST',
        }),
        subscription(),
      );
      await service.settleInvoicePaid(
        'inv-1',
        evidence({ reference: 'chg_SECOND' }),
      );
      expect(exceptions.raiseQuietly).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: RECONCILIATION_KIND.DUPLICATE_CAPTURE,
          objectId: 'chg_SECOND',
          details: expect.objectContaining({ firstChargeId: 'chg_FIRST' }),
        }),
      );
    });

    it('a PAID invoice whose subscription could not take the payment raises STATUS_MISMATCH (unapplied)', async () => {
      arrange(
        invoice(),
        subscription({ status: SubscriptionStatus.CANCELLED }),
      );
      const res = await service.settleInvoicePaid('inv-1', evidence());
      expect(res.outcome).toBe('settled_unapplied');
      expect(exceptions.raiseQuietly).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: RECONCILIATION_KIND.STATUS_MISMATCH,
          objectId: 'chg_1',
          details: expect.objectContaining({
            reason: 'subscription_cancelled',
          }),
        }),
      );
    });

    it('records nothing for a normal settlement, an idempotent replay, or the same charge seen twice', async () => {
      arrange(invoice(), subscription());
      expect(
        (await service.settleInvoicePaid('inv-1', evidence())).outcome,
      ).toBe('settled');
      arrange(
        invoice({ status: InvoiceStatus.PAID, provider_reference: 'chg_1' }),
        subscription(),
      );
      await service.settleInvoicePaid(
        'inv-1',
        evidence({ webhookEventId: null }),
      );
      expect(exceptions.raiseQuietly).not.toHaveBeenCalled();
    });
  });

  describe('marking the invoice PAID', () => {
    it('sets the paid facts, clears every in-flight marker, and stores the dedupe key', async () => {
      const inv = invoice();
      arrange(inv, subscription());
      const res = await service.settleInvoicePaid('inv-1', evidence());

      expect(res.outcome).toBe('settled');
      expect(inv).toMatchObject({
        status: InvoiceStatus.PAID,
        provider_reference: 'chg_1',
        provider: 'tap',
        failure_reason: null,
        failure_class: null,
        charge_started_at: null,
        checkout_started_at: null,
        next_retry_at: null,
        webhook_event_id: 'tap:chg_1:CAPTURED',
      });
      expect(inv.paid_at).toBeInstanceOf(Date);
      expect(invoiceRepo.save).toHaveBeenCalledWith(inv);
    });

    it('records the saved card that was CHARGED on a merchant-initiated renewal', async () => {
      const inv = invoice({
        kind: SubscriptionInvoiceKind.RENEWAL,
        period_start: new Date('2026-10-01T00:00:00.000Z'),
      });
      arrange(inv, subscription({ status: SubscriptionStatus.PAST_DUE }));
      await service.settleInvoicePaid(
        'inv-1',
        evidence({
          source: 'charge',
          paymentMethodId: 'pm-7',
          webhookEventId: null,
        }),
      );
      expect(inv.payment_method_id).toBe('pm-7');
    });

    it('a legacy (kind-less) invoice only marks itself PAID — the subscription is never touched', async () => {
      const inv = invoice({ kind: null, target_plan_id: null });
      arrange(inv, subscription({ status: SubscriptionStatus.ACTIVE }));
      const res = await service.settleInvoicePaid('inv-1', evidence());
      expect(res.outcome).toBe('settled');
      expect(subRepo.findOne).not.toHaveBeenCalled();
      expect(subRepo.save).not.toHaveBeenCalled();
      expect(access.invalidate).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      // still audited + receipted
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_PAYMENT_SETTLED,
        }),
      );
      expect(email.sendInvoice).toHaveBeenCalled();
    });
  });

  // ───────────────────────────── lifecycle by kind ───────────────────────── //

  describe('INITIAL — PENDING_PAYMENT → ACTIVE, the period counted from the payment', () => {
    it('activates, starts the period now, realigns the invoice to it, and announces the activation', async () => {
      const inv = invoice();
      const sub = subscription();
      arrange(inv, sub);
      const before = Date.now();

      const res = await service.settleInvoicePaid('inv-1', evidence());

      expect(res.outcome).toBe('settled');
      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      expect(sub.starts_at.getTime()).toBeGreaterThanOrEqual(before);
      expect(sub.ends_at).toEqual(
        computeNextPeriodEnd(sub.starts_at, PLAN_A as never),
      );
      expect(sub.grace_started_at).toBeNull();
      expect(sub.pending_plan).toBeNull();
      // the invoice covers the period the payment actually started
      expect(inv.period_start).toEqual(sub.starts_at);
      expect(inv.period_end).toEqual(sub.ends_at);
      expect(subRepo.save).toHaveBeenCalledWith(sub);
      expect(access.invalidate).toHaveBeenCalledWith(TENANT);
      expect(emitted(SubscriptionActivatedEvent)).toHaveLength(1);
      expect(emitted(SubscriptionActivatedEvent)[0][1]).toMatchObject({
        tenantId: TENANT,
        subscriptionId: 'sub-1',
        planId: 'plan-a',
      });
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_PAYMENT_SETTLED,
          entityId: 'inv-1',
        }),
      );
      expect(email.sendInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'owner@clinic.test',
          amount: '100.00',
          planName: 'Basic',
        }),
      );
    });

    it('uses the plan the invoice was issued for, even if the subscription row says otherwise', async () => {
      const inv = invoice({ target_plan_id: 'plan-y' });
      const sub = subscription({ plan: PLAN_A });
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValueOnce(PLAN_YEARLY);

      await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedMinorUnits: 10000 }),
      );

      expect(sub.plan).toBe(PLAN_YEARLY);
      expect(sub.ends_at).toEqual(
        computeNextPeriodEnd(sub.starts_at, PLAN_YEARLY as never),
      );
    });

    it.each([
      SubscriptionStatus.ACTIVE,
      SubscriptionStatus.CANCELLED,
      SubscriptionStatus.SUSPENDED,
      SubscriptionStatus.PAST_DUE,
    ])(
      'a payment for an initial invoice whose subscription is %s is recorded but NOT applied — PAID, ALERT, no silent (re)activation',
      async (status) => {
        const inv = invoice();
        const sub = subscription({ status });
        arrange(inv, sub);
        const err = jest
          .spyOn((service as any).logger, 'error')
          .mockImplementation();

        const res = await service.settleInvoicePaid('inv-1', evidence());

        expect(res.outcome).toBe('settled_unapplied');
        expect(res.reason).toBe(`subscription_${status.toLowerCase()}`);
        expect(inv.status).toBe(InvoiceStatus.PAID); // money moved: recorded
        expect(sub.status).toBe(status); // …but the subscription is untouched
        expect(subRepo.save).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(err).toHaveBeenCalledWith(expect.stringContaining('ALERT'));
        expect(audit.record).toHaveBeenCalledWith(
          expect.objectContaining({
            action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_PAYMENT_UNAPPLIED,
          }),
        );
        expect(email.sendInvoice).not.toHaveBeenCalled();
      },
    );

    it('a missing subscription or plan is recorded unapplied, never thrown', async () => {
      arrange(invoice(), null);
      expect(
        (await service.settleInvoicePaid('inv-1', evidence())).reason,
      ).toBe('subscription_missing');

      arrange(invoice({ target_plan_id: 'gone' }), subscription());
      planRepo.findOne.mockResolvedValueOnce(null);
      expect(
        (await service.settleInvoicePaid('inv-1', evidence())).reason,
      ).toBe('target_plan_missing');
    });
  });

  describe('REACTIVATION', () => {
    it('brings a PENDING_PAYMENT subscription back ACTIVE with auto-renew on, and announces the reactivation', async () => {
      const inv = invoice({ kind: SubscriptionInvoiceKind.REACTIVATION });
      const sub = subscription({ auto_renew: false });
      arrange(inv, sub);
      await service.settleInvoicePaid('inv-1', evidence());
      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      expect(sub.auto_renew).toBe(true);
      expect(emitted(SubscriptionReactivatedEvent)).toHaveLength(1);
      expect(emitted(SubscriptionActivatedEvent)).toHaveLength(0);
    });

    it.each([SubscriptionStatus.PAST_DUE, SubscriptionStatus.GRACE_EXPIRED])(
      'also revives a lapsed %s subscription with a fresh period from the payment',
      async (status) => {
        const sub = subscription({ status });
        arrange(invoice({ kind: SubscriptionInvoiceKind.REACTIVATION }), sub);
        const res = await service.settleInvoicePaid('inv-1', evidence());
        expect(res.outcome).toBe('settled');
        expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
        expect(sub.grace_started_at).toBeNull();
        expect(sub.starts_at.getTime()).toBeGreaterThan(
          new Date('2026-10-02T00:00:00.000Z').getTime(),
        );
      },
    );

    it('is not applied to a CANCELLED subscription', async () => {
      arrange(
        invoice({ kind: SubscriptionInvoiceKind.REACTIVATION }),
        subscription({ status: SubscriptionStatus.CANCELLED }),
      );
      expect(
        (await service.settleInvoicePaid('inv-1', evidence())).outcome,
      ).toBe('settled_unapplied');
    });
  });

  describe('UPGRADE (fresh period) — the plan switches ONLY on payment, a full period from the payment (trial / lapsed / free / other cycle)', () => {
    it('switches to the plan paid for, ACTIVE, a fresh period from the payment, and clears a scheduled downgrade', async () => {
      const inv = invoice({
        kind: SubscriptionInvoiceKind.UPGRADE,
        target_plan_id: 'plan-b',
        amount: '300.00',
      });
      const sub = subscription({
        status: SubscriptionStatus.ACTIVE,
        plan: PLAN_A,
        pending_plan: PLAN_A,
      });
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValueOnce(PLAN_B);
      const before = Date.now();

      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedMinorUnits: 30000 }),
      );

      expect(res.outcome).toBe('settled');
      expect(sub.plan).toBe(PLAN_B);
      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      expect(sub.pending_plan).toBeNull();
      expect(sub.starts_at.getTime()).toBeGreaterThanOrEqual(before);
      expect(sub.ends_at).toEqual(
        computeNextPeriodEnd(sub.starts_at, PLAN_B as never),
      );
      expect(inv.period_start).toEqual(sub.starts_at);
      expect(emitted(SubscriptionPlanChangedEvent)).toHaveLength(1);
      expect(emitted(SubscriptionPlanChangedEvent)[0][1]).toMatchObject({
        newPlanId: 'plan-b',
      });
      expect(access.invalidate).toHaveBeenCalledWith(TENANT);
    });

    it('trial → paid: the TRIAL subscription becomes ACTIVE on the paid plan', async () => {
      const sub = subscription({ status: SubscriptionStatus.TRIAL });
      arrange(
        invoice({
          kind: SubscriptionInvoiceKind.UPGRADE,
          target_plan_id: 'plan-b',
          amount: '300.00',
        }),
        sub,
      );
      planRepo.findOne.mockResolvedValueOnce(PLAN_B);
      await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedMinorUnits: 30000 }),
      );
      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      expect(sub.plan).toBe(PLAN_B);
    });

    it.each([SubscriptionStatus.PAST_DUE, SubscriptionStatus.GRACE_EXPIRED])(
      'an upgrade paid from %s restores ACTIVE and clears the grace markers',
      async (status) => {
        const sub = subscription({ status });
        arrange(
          invoice({
            kind: SubscriptionInvoiceKind.UPGRADE,
            target_plan_id: 'plan-a',
          }),
          sub,
        );
        await service.settleInvoicePaid('inv-1', evidence());
        expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
        expect(sub.grace_started_at).toBeNull();
        expect(sub.grace_expired_at).toBeNull();
      },
    );

    it.each([
      SubscriptionStatus.CANCELLED,
      SubscriptionStatus.SUSPENDED,
      SubscriptionStatus.PENDING_PAYMENT,
    ])(
      'is NOT applied to a %s subscription (recorded, ALERT)',
      async (status) => {
        const sub = subscription({ status });
        arrange(invoice({ kind: SubscriptionInvoiceKind.UPGRADE }), sub);
        const res = await service.settleInvoicePaid('inv-1', evidence());
        expect(res.outcome).toBe('settled_unapplied');
        expect(sub.status).toBe(status);
      },
    );
  });

  describe('UPGRADE (prorated, mid-period) — the plan switches on payment, the period and renewal date do NOT move', () => {
    // Pinned clock: the subscription's period is Oct 1 -> Nov 1 2026 and the quote is for Oct 16 -> Nov 1.
    beforeEach(() => {
      jest.useFakeTimers({
        now: new Date('2026-10-16T12:00:00.000Z'),
        doNotFake: [
          'nextTick',
          'setImmediate',
          'setTimeout',
          'setInterval',
          'clearTimeout',
          'clearInterval',
          'queueMicrotask',
        ],
      });
    });
    afterEach(() => jest.useRealTimers());

    const RENEWS = new Date('2026-11-01T00:00:00.000Z');
    const prorated = (over: Record<string, unknown> = {}) =>
      invoice({
        kind: SubscriptionInvoiceKind.UPGRADE,
        target_plan_id: 'plan-b',
        amount: '100.00', // the difference for half a period: (300 - 100) / 2
        period_start: new Date('2026-10-16T00:00:00.000Z'),
        period_end: RENEWS,
        ...over,
      });
    const running = (over: Record<string, unknown> = {}) =>
      subscription({
        status: SubscriptionStatus.ACTIVE,
        plan: PLAN_A,
        starts_at: new Date('2026-10-01T00:00:00.000Z'),
        ends_at: RENEWS,
        grace_started_at: null,
        ...over,
      });

    it('switches the plan, keeps starts_at / ends_at and the invoice period, clears a scheduled downgrade', async () => {
      const inv = prorated();
      const sub = running({ pending_plan: PLAN_A });
      const startsAt = sub.starts_at;
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValueOnce(PLAN_B);

      const res = await service.settleInvoicePaid('inv-1', evidence());

      expect(res.outcome).toBe('settled');
      expect(sub.plan).toBe(PLAN_B);
      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      expect(sub.pending_plan).toBeNull();
      // the original renewal date is untouched
      expect(sub.ends_at).toBe(RENEWS);
      expect(sub.starts_at).toBe(startsAt);
      expect(inv.period_start).toEqual(new Date('2026-10-16T00:00:00.000Z'));
      expect(inv.period_end).toBe(RENEWS);
      expect(inv.status).toBe(InvoiceStatus.PAID);
      expect(emitted(SubscriptionPlanChangedEvent)).toHaveLength(1);
      expect(access.invalidate).toHaveBeenCalledWith(TENANT);
    });

    it('a duplicate webhook for the same charge changes nothing the second time', async () => {
      const inv = prorated();
      const sub = running();
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValue(PLAN_B);

      const first = await service.settleInvoicePaid('inv-1', evidence());
      const second = await service.settleInvoicePaid('inv-1', evidence());

      expect(first.outcome).toBe('settled');
      expect(second.outcome).toBe('already_paid');
      expect(sub.ends_at).toBe(RENEWS);
      expect(emitted(SubscriptionPlanChangedEvent)).toHaveLength(1);
      expect(exceptions.raiseQuietly).not.toHaveBeenCalled();
    });

    it('a second charge captured for the same paid invoice is flagged, never applied again', async () => {
      const inv = prorated();
      arrange(inv, running());
      planRepo.findOne.mockResolvedValue(PLAN_B);
      await service.settleInvoicePaid('inv-1', evidence());

      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ reference: 'chg_2', webhookEventId: 'tap:chg_2:CAPTURED' }),
      );

      expect(res.outcome).toBe('already_paid');
      expect(exceptions.raiseQuietly).toHaveBeenCalledTimes(1);
      expect(emitted(SubscriptionPlanChangedEvent)).toHaveLength(1);
    });

    it('a capture for the FULL new price (not the difference) is rejected: nothing booked, nothing applied', async () => {
      const inv = prorated();
      const sub = running();
      arrange(inv, sub);
      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedMinorUnits: 30000 }),
      );
      expect(res.outcome).toBe('rejected');
      expect(res.reason).toBe('amount_mismatch');
      expect(inv.status).toBe(InvoiceStatus.OPEN);
      expect(sub.plan).toBe(PLAN_A);
    });

    it.each([
      [
        'the subscription renewed since the quote (ends_at moved)',
        { starts_at: RENEWS, ends_at: new Date('2026-12-01T00:00:00.000Z') },
      ],
      ['the subscription went PAST_DUE', { status: SubscriptionStatus.PAST_DUE }],
      [
        'the period ended before the payment landed',
        { ends_at: new Date('2026-10-16T06:00:00.000Z') },
      ],
    ])(
      'is booked but NOT applied when %s (no free Silver time on an unpriced period)',
      async (_l, change) => {
        const inv = prorated();
        const sub = running(change);
        const before = { plan: sub.plan, ends: sub.ends_at, starts: sub.starts_at };
        arrange(inv, sub);
        planRepo.findOne.mockResolvedValue(PLAN_B);

        const res = await service.settleInvoicePaid('inv-1', evidence());

        expect(res.outcome).toBe('settled_unapplied');
        expect(res.reason).toBe('upgrade_period_stale');
        expect(inv.status).toBe(InvoiceStatus.PAID);
        expect(sub.plan).toBe(before.plan);
        expect(sub.ends_at).toBe(before.ends);
        expect(sub.starts_at).toBe(before.starts);
        expect((inv as { held_at?: Date | null }).held_at ?? null).toBeNull(); // a refund case, not a held one
        // it bought no period: refunding it can never end the subscription's current period
        expect(inv.period_end).toEqual(inv.period_start);
        expect(emitted(SubscriptionPlanChangedEvent)).toHaveLength(0);
        // flagged for an operator to refund
        expect(exceptions.raiseQuietly).toHaveBeenCalledTimes(1);
      },
    );

    it('is HELD (not applied) while usage exceeds the new plan, and the period is still untouched', async () => {
      planFit.exceeded.mockResolvedValue([{ resource: 'branches' }]);
      const inv = prorated() as ReturnType<typeof invoice> & {
        held_at?: Date | null;
      };
      const sub = running();
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValue(PLAN_B);

      const res = await service.settleInvoicePaid('inv-1', evidence());

      expect(res.outcome).toBe('settled_unapplied');
      expect(inv.held_at).toBeInstanceOf(Date);
      expect(sub.plan).toBe(PLAN_A);
      expect(sub.ends_at).toBe(RENEWS);
    });

    it('a held prorated payment applies later while its period still runs, keeping the renewal date', async () => {
      const inv = {
        ...prorated({ status: InvoiceStatus.PAID }),
        held_at: new Date('2026-10-16T01:00:00.000Z'),
      } as ReturnType<typeof invoice> & { held_at: Date | null };
      const sub = running();
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValue(PLAN_B);

      await expect(service.applyHeldInvoice(TENANT, 'inv-1')).resolves.toBe(
        'applied',
      );
      expect(sub.plan).toBe(PLAN_B);
      expect(sub.ends_at).toBe(RENEWS);
      expect(inv.held_at).toBeNull();
    });

    it('a held prorated payment whose period has moved on releases the hold (it must not block the clinic forever) and is never applied', async () => {
      const inv = {
        ...prorated({ status: InvoiceStatus.PAID }),
        held_at: new Date('2026-10-16T01:00:00.000Z'),
      } as ReturnType<typeof invoice> & { held_at: Date | null };
      const sub = running({
        starts_at: RENEWS,
        ends_at: new Date('2026-12-01T00:00:00.000Z'),
      });
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValue(PLAN_B);

      await expect(service.applyHeldInvoice(TENANT, 'inv-1')).resolves.toBe(
        'not_held',
      );
      expect(inv.held_at).toBeNull();
      expect(sub.plan).toBe(PLAN_A);
      expect(emitted(SubscriptionPlanChangedEvent)).toHaveLength(0);
    });

    it('a quote that bills a FULL cycle (trial / lapsed / free / other cycle) still starts a fresh period from the payment', async () => {
      const sub = running({ status: SubscriptionStatus.PAST_DUE });
      const inv = invoice({
        kind: SubscriptionInvoiceKind.UPGRADE,
        target_plan_id: 'plan-b',
        amount: '300.00',
        period_start: new Date('2026-10-16T00:00:00.000Z'),
        period_end: new Date('2026-11-16T00:00:00.000Z'),
      });
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValue(PLAN_B);

      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedMinorUnits: 30000 }),
      );

      expect(res.outcome).toBe('settled');
      expect(sub.plan).toBe(PLAN_B);
      expect(sub.starts_at.getTime()).toBe(Date.now());
      expect(sub.ends_at).toEqual(
        computeNextPeriodEnd(sub.starts_at, PLAN_B as never),
      );
    });
  });

  describe('UPGRADE Monthly -> Yearly (credited) — annual price minus the unused month, a fresh annual cycle from the payment', () => {
    // Pinned clock: the monthly period is Oct 1 -> Nov 1 2026 (31 days), the quote was issued Oct 16 00:00.
    const NOW = new Date('2026-10-16T12:00:00.000Z');
    beforeEach(() => {
      jest.useFakeTimers({
        now: NOW,
        doNotFake: [
          'nextTick',
          'setImmediate',
          'setTimeout',
          'setInterval',
          'clearTimeout',
          'clearInterval',
          'queueMicrotask',
        ],
      });
    });
    afterEach(() => jest.useRealTimers());

    const MONTH_START = new Date('2026-10-01T00:00:00.000Z');
    const MONTH_END = new Date('2026-11-01T00:00:00.000Z');
    const QUOTED_AT = new Date('2026-10-16T00:00:00.000Z');
    const running = (over: Record<string, unknown> = {}) =>
      subscription({
        status: SubscriptionStatus.ACTIVE,
        plan: PLAN_A,
        starts_at: MONTH_START,
        ends_at: MONTH_END,
        grace_started_at: null,
        ...over,
      });
    // 16 of 31 days left of a 100.00 month: credit 51.61; 900.00 - 51.61 = 848.39
    const quote = quoteCycleChangeCredit(
      running() as never,
      PLAN_YEARLY as never,
      QUOTED_AT,
    )!;
    const credited = (over: Record<string, unknown> = {}) =>
      invoice({
        kind: SubscriptionInvoiceKind.UPGRADE,
        target_plan_id: 'plan-y',
        amount: (quote.amountMinor / 100).toFixed(2),
        period_start: quote.periodStart,
        period_end: quote.periodEnd,
        ...over,
      });
    const paid = (over: Partial<SettleEvidence> = {}) =>
      evidence({ capturedMinorUnits: quote.amountMinor, ...over });

    it('the quote itself: credit 51.61, due 848.39, invoiced for a full year from the quote', () => {
      expect(quote.creditMinor).toBe(5161);
      expect(quote.amountMinor).toBe(84839);
      expect(quote.periodEnd).toEqual(new Date('2027-10-16T00:00:00.000Z'));
    });

    it('on payment: annual plan NOW, cycle starts at the payment and renews 12 months later', async () => {
      const inv = credited();
      const sub = running({ pending_plan: PLAN_A });
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValueOnce(PLAN_YEARLY);

      const res = await service.settleInvoicePaid('inv-1', paid());

      expect(res.outcome).toBe('settled');
      expect(sub.plan).toBe(PLAN_YEARLY);
      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      expect(sub.pending_plan).toBeNull();
      expect(sub.starts_at).toEqual(NOW);
      expect(sub.ends_at).toEqual(new Date('2027-10-16T12:00:00.000Z'));
      // the invoice covers the annual period the payment actually started
      expect(inv.period_start).toEqual(NOW);
      expect(inv.period_end).toEqual(sub.ends_at);
      expect(emitted(SubscriptionPlanChangedEvent)).toHaveLength(1);
      expect(access.invalidate).toHaveBeenCalledWith(TENANT);
    });

    it('a duplicate webhook changes nothing the second time', async () => {
      const inv = credited();
      const sub = running();
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValue(PLAN_YEARLY);

      expect((await service.settleInvoicePaid('inv-1', paid())).outcome).toBe('settled');
      const endsAt = sub.ends_at;
      expect((await service.settleInvoicePaid('inv-1', paid())).outcome).toBe('already_paid');
      expect(sub.ends_at).toBe(endsAt);
      expect(emitted(SubscriptionPlanChangedEvent)).toHaveLength(1);
    });

    it('a capture for the FULL annual price (credit ignored) is rejected: nothing booked, nothing applied', async () => {
      const inv = credited();
      const sub = running();
      arrange(inv, sub);
      const res = await service.settleInvoicePaid('inv-1', paid({ capturedMinorUnits: 90000 }));
      expect(res).toMatchObject({ outcome: 'rejected', reason: 'amount_mismatch' });
      expect(inv.status).toBe(InvoiceStatus.OPEN);
      expect(sub.plan).toBe(PLAN_A);
    });

    it.each([
      ['the month renewed since the quote', { starts_at: MONTH_END, ends_at: new Date('2026-12-01T00:00:00.000Z') }],
      ['the subscription went PAST_DUE', { status: SubscriptionStatus.PAST_DUE }],
      ['the credited month ended before the payment landed', { ends_at: new Date('2026-10-16T06:00:00.000Z') }],
      ['the current plan changed since the quote', { plan: { ...PLAN_A, id: 'plan-c', price: '150.00' } }],
    ])('is booked but NOT applied when %s (no unbacked credit, no free time)', async (_l, change) => {
      const inv = credited();
      const sub = running(change);
      const before = { plan: sub.plan, starts: sub.starts_at, ends: sub.ends_at };
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValue(PLAN_YEARLY);

      const res = await service.settleInvoicePaid('inv-1', paid());

      expect(res.outcome).toBe('settled_unapplied');
      expect(res.reason).toBe('upgrade_period_stale');
      expect(inv.status).toBe(InvoiceStatus.PAID);
      expect(sub.plan).toBe(before.plan);
      expect(sub.starts_at).toBe(before.starts);
      expect(sub.ends_at).toBe(before.ends);
      // it bought no period: a later refund can never end the clinic's subscription
      expect(inv.period_end).toEqual(inv.period_start);
      expect(emitted(SubscriptionPlanChangedEvent)).toHaveLength(0);
      expect(exceptions.raiseQuietly).toHaveBeenCalledTimes(1);
    });

    it('is HELD while usage exceeds the annual plan, then applies later in the same month from that moment', async () => {
      planFit.exceeded.mockResolvedValueOnce([{ resource: 'branches' }]);
      const inv = credited() as ReturnType<typeof invoice> & { held_at?: Date | null };
      const sub = running();
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValue(PLAN_YEARLY);

      const res = await service.settleInvoicePaid('inv-1', paid());
      expect(res.outcome).toBe('settled_unapplied');
      expect(inv.held_at).toBeInstanceOf(Date);
      expect(sub.plan).toBe(PLAN_A);

      await expect(service.applyHeldInvoice(TENANT, 'inv-1')).resolves.toBe('applied');
      expect(sub.plan).toBe(PLAN_YEARLY);
      expect(sub.ends_at).toEqual(computeNextPeriodEnd(sub.starts_at, PLAN_YEARLY as never));
      expect(inv.held_at).toBeNull();
    });

    it('a held credited payment whose month has moved on releases the hold and is never applied', async () => {
      const inv = {
        ...credited({ status: InvoiceStatus.PAID }),
        held_at: new Date('2026-10-16T01:00:00.000Z'),
      } as ReturnType<typeof invoice> & { held_at: Date | null };
      const sub = running({ starts_at: MONTH_END, ends_at: new Date('2026-12-01T00:00:00.000Z') });
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValue(PLAN_YEARLY);

      await expect(service.applyHeldInvoice(TENANT, 'inv-1')).resolves.toBe('not_held');
      expect(inv.held_at).toBeNull();
      expect(inv.period_end).toEqual(inv.period_start);
      expect(sub.plan).toBe(PLAN_A);
    });

    it('a FULL-price annual quote (e.g. from a trial) keeps the previous behaviour: fresh annual period', async () => {
      const inv = credited({ amount: '900.00' });
      const sub = running({ status: SubscriptionStatus.TRIAL });
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValue(PLAN_YEARLY);

      const res = await service.settleInvoicePaid('inv-1', paid({ capturedMinorUnits: 90000 }));

      expect(res.outcome).toBe('settled');
      expect(sub.plan).toBe(PLAN_YEARLY);
      expect(sub.starts_at).toEqual(NOW);
      expect(sub.ends_at).toEqual(new Date('2027-10-16T12:00:00.000Z'));
    });
  });

  describe('RENEWAL — the next period, plan = what the invoice billed', () => {
    // Only the clock is pinned: these periods are dated October 2026 and the
    // late-payment rule (FIN-S5) compares them with "now".
    beforeEach(() => {
      jest.useFakeTimers({
        now: new Date('2026-10-15T00:00:00.000Z'),
        doNotFake: [
          'nextTick',
          'setImmediate',
          'setTimeout',
          'setInterval',
          'clearTimeout',
          'clearInterval',
          'queueMicrotask',
        ],
      });
    });
    afterEach(() => jest.useRealTimers());

    const renewal = (over: Record<string, unknown> = {}) =>
      invoice({
        kind: SubscriptionInvoiceKind.RENEWAL,
        target_plan_id: 'plan-a',
        period_start: new Date('2026-10-01T00:00:00.000Z'), // == the subscription's ends_at
        period_end: new Date('2026-11-01T00:00:00.000Z'),
        ...over,
      });

    it('advances the period from the OLD end (not from the payment), revives ACTIVE, clears grace, and leaves the plan alone', async () => {
      const oldEnd = new Date('2026-10-01T00:00:00.000Z');
      const sub = subscription({
        status: SubscriptionStatus.PAST_DUE,
        ends_at: oldEnd,
      });
      arrange(renewal(), sub);

      const res = await service.settleInvoicePaid('inv-1', evidence());

      expect(res.outcome).toBe('settled');
      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      expect(sub.starts_at).toEqual(oldEnd); // continuity: no gap, no overlap
      expect(sub.ends_at).toEqual(
        computeNextPeriodEnd(oldEnd, PLAN_A as never),
      );
      expect(sub.grace_started_at).toBeNull();
      expect(sub.grace_expired_at).toBeNull();
      expect(sub.plan).toBe(PLAN_A);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_RENEWAL_SETTLED,
        }),
      );
      expect(emitter.emit).not.toHaveBeenCalled(); // no domain event for a renewal (unchanged)
      expect(email.sendInvoice).toHaveBeenCalled();
    });

    it('applies the SCHEDULED DOWNGRADE when the invoice billed the lower plan, and clears it', async () => {
      const sub = subscription({
        status: SubscriptionStatus.PAST_DUE,
        plan: PLAN_B,
        pending_plan: PLAN_A,
      });
      arrange(renewal({ target_plan_id: 'plan-a' }), sub);
      planRepo.findOne.mockResolvedValueOnce(PLAN_A);

      await service.settleInvoicePaid('inv-1', evidence());

      expect(sub.plan).toBe(PLAN_A);
      expect(sub.pending_plan).toBeNull();
    });

    it('does NOT apply a downgrade that was scheduled AFTER this invoice was issued — it was billed at the old price', async () => {
      const sub = subscription({
        status: SubscriptionStatus.PAST_DUE,
        plan: PLAN_B,
        pending_plan: PLAN_A, // scheduled meanwhile
      });
      arrange(renewal({ target_plan_id: 'plan-b', amount: '300.00' }), sub);

      await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedMinorUnits: 30000 }),
      );

      expect(sub.plan).toBe(PLAN_B); // still what was paid for
      expect(sub.pending_plan).toBe(PLAN_A); // waits for the NEXT renewal
    });

    it('the period length follows the plan that is now billed (monthly → yearly)', async () => {
      const oldEnd = new Date('2026-10-01T00:00:00.000Z');
      const sub = subscription({
        status: SubscriptionStatus.PAST_DUE,
        ends_at: oldEnd,
      });
      arrange(renewal({ target_plan_id: 'plan-y', amount: '900.00' }), sub);
      planRepo.findOne.mockResolvedValueOnce(PLAN_YEARLY);
      await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedMinorUnits: 90000 }),
      );
      expect(sub.ends_at).toEqual(
        computeNextPeriodEnd(oldEnd, PLAN_YEARLY as never),
      );
    });

    it('FIN-S5 (D-4): a renewal paid AFTER the period it bills has already ended counts the new period from the payment, and the invoice follows', async () => {
      const oldEnd = new Date('2026-08-01T00:00:00.000Z'); // a month and a half ago
      const sub = subscription({
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: oldEnd,
      });
      const inv = renewal({
        period_start: oldEnd,
        period_end: new Date('2026-09-01T00:00:00.000Z'),
      });
      arrange(inv, sub);

      const res = await service.settleInvoicePaid('inv-1', evidence());
      const paidAt = new Date('2026-10-15T00:00:00.000Z');

      expect(res.outcome).toBe('settled');
      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      expect(sub.starts_at).toEqual(paidAt);
      expect(sub.ends_at).toEqual(
        computeNextPeriodEnd(paidAt, PLAN_A as never),
      );
      expect(sub.ends_at.getTime()).toBeGreaterThan(paidAt.getTime());
      expect(inv.period_start).toEqual(paidAt);
      expect(inv.period_end).toEqual(sub.ends_at);
    });

    it('FIN-S5: a renewal paid within the period it bills still counts from the OLD end (continuity unchanged)', async () => {
      const oldEnd = new Date('2026-10-01T00:00:00.000Z');
      const sub = subscription({
        status: SubscriptionStatus.PAST_DUE,
        ends_at: oldEnd,
      });
      arrange(renewal(), sub);
      await service.settleInvoicePaid('inv-1', evidence());
      expect(sub.starts_at).toEqual(oldEnd);
    });

    it('a STALE renewal invoice (the subscription already moved past its period) is recorded but NOT applied — it would advance the clinic twice', async () => {
      const sub = subscription({
        status: SubscriptionStatus.ACTIVE,
        ends_at: new Date('2026-11-01T00:00:00.000Z'), // already renewed once
      });
      arrange(renewal(), sub); // invoice period_start 2026-10-01 ≠ ends_at
      const res = await service.settleInvoicePaid('inv-1', evidence());
      expect(res).toMatchObject({
        outcome: 'settled_unapplied',
        reason: 'renewal_period_stale',
      });
      expect(sub.ends_at).toEqual(new Date('2026-11-01T00:00:00.000Z'));
      expect(subRepo.save).not.toHaveBeenCalled();
    });

    it.each([
      SubscriptionStatus.CANCELLED,
      SubscriptionStatus.SUSPENDED,
      SubscriptionStatus.PENDING_PAYMENT,
    ])('is not applied to a %s subscription', async (status) => {
      arrange(renewal(), subscription({ status }));
      expect(
        (await service.settleInvoicePaid('inv-1', evidence())).outcome,
      ).toBe('settled_unapplied');
    });

    it('an unknown future kind is recorded, nothing applied', async () => {
      arrange(invoice({ kind: 'SOMETHING_NEW' }), subscription());
      const res = await service.settleInvoicePaid('inv-1', evidence());
      expect(res).toMatchObject({
        outcome: 'settled_unapplied',
        reason: 'unknown_kind',
      });
    });
  });

  // ───────────────────────────── saved card ───────────────────────────── //

  describe('the saved card', () => {
    const saved = {
      provider: 'tap',
      customerId: 'cus_1',
      cardId: 'card_1',
      agreementId: 'agr_1',
      recurringCapable: true,
    };

    it('is stored INSIDE the transaction as the default, and linked to the invoice', async () => {
      const inv = invoice();
      arrange(inv, subscription());

      await service.settleInvoicePaid(
        'inv-1',
        evidence({ savedPaymentMethod: saved }),
      );

      expect(methods.upsertDefault).toHaveBeenCalledWith(
        manager,
        TENANT,
        saved,
        'inv-1',
      );
      expect(inv.payment_method_id).toBe('pm-1');
    });

    it("is stored even for a legacy invoice (the card is the clinic's, whatever the invoice buys)", async () => {
      arrange(invoice({ kind: null }), subscription());
      await service.settleInvoicePaid(
        'inv-1',
        evidence({ savedPaymentMethod: saved }),
      );
      expect(methods.upsertDefault).toHaveBeenCalled();
    });

    it('a card that cannot be attached (belongs to another tenant) does not stop the payment from settling', async () => {
      methods.upsertDefault.mockResolvedValueOnce(null);
      const inv = invoice();
      arrange(inv, subscription());
      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ savedPaymentMethod: saved }),
      );
      expect(res.outcome).toBe('settled');
      expect(inv.payment_method_id).toBeNull();
    });

    it('nothing is stored when the charge saved no card', async () => {
      arrange(invoice(), subscription());
      await service.settleInvoicePaid('inv-1', evidence());
      expect(methods.upsertDefault).not.toHaveBeenCalled();
    });
  });

  // ───────────────────────────── after commit ───────────────────────────── //

  describe('after the commit', () => {
    it('never rolls the settlement back because a notification failed', async () => {
      arrange(invoice(), subscription());
      audit.record.mockRejectedValueOnce(new Error('audit down'));
      email.sendInvoice.mockImplementationOnce(() => {
        throw new Error('smtp down');
      });
      const res = await service.settleInvoicePaid('inv-1', evidence());
      expect(res.outcome).toBe('settled');
    });

    it('sends no receipt when the clinic has no contact e-mail', async () => {
      tenants.findOne.mockResolvedValueOnce({
        id: TENANT,
        contact_email: null,
      });
      arrange(invoice(), subscription());
      await service.settleInvoicePaid('inv-1', evidence());
      expect(email.sendInvoice).not.toHaveBeenCalled();
    });

    it('the transaction itself failing (a database error) propagates so the gateway retries', async () => {
      invoiceRepo.findOne.mockRejectedValueOnce(new Error('db down'));
      await expect(
        service.settleInvoicePaid('inv-1', evidence()),
      ).rejects.toThrow('db down');
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('CUSTOM 6-month plan — settlement applies the plan own duration', () => {
    it('INITIAL: a paid 6-month plan runs exactly 6 calendar months from the payment', async () => {
      const inv = invoice({ target_plan_id: 'plan-6m', amount: '540.00' });
      const sub = subscription({ plan: PLAN_6M });
      arrange(inv, sub);
      planRepo.findOne.mockResolvedValueOnce(PLAN_6M);

      const res = await service.settleInvoicePaid(
        'inv-1',
        evidence({ capturedMinorUnits: 54000 }),
      );

      expect(res.outcome).toBe('settled');
      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      const start = sub.starts_at;
      const expected = new Date(start);
      expected.setUTCMonth(expected.getUTCMonth() + 6);
      // (the payment day is never past the 28th-clamp edge in a way that differs here)
      if (start.getUTCDate() <= 28) expect(sub.ends_at).toEqual(expected);
      expect(sub.ends_at).toEqual(
        computeNextPeriodEnd(start, PLAN_6M as never),
      );
      expect(inv.period_end).toEqual(sub.ends_at);
    });

    it('RENEWAL: the next 6-month period starts where the paid one ended (2026-11-18 → 2027-05-18)', async () => {
      jest.useFakeTimers({
        now: new Date('2026-11-20T00:00:00.000Z'),
        doNotFake: [
          'nextTick',
          'setImmediate',
          'setTimeout',
          'setInterval',
          'clearTimeout',
          'clearInterval',
          'queueMicrotask',
        ],
      });
      try {
        const oldEnd = new Date('2026-11-18T00:00:00.000Z');
        const inv = invoice({
          kind: SubscriptionInvoiceKind.RENEWAL,
          target_plan_id: 'plan-6m',
          amount: '540.00',
          period_start: oldEnd,
          period_end: new Date('2027-05-18T00:00:00.000Z'),
        });
        const sub = subscription({
          status: SubscriptionStatus.PAST_DUE,
          plan: PLAN_6M,
          starts_at: new Date('2026-05-18T00:00:00.000Z'),
          ends_at: oldEnd,
        });
        arrange(inv, sub);
        planRepo.findOne.mockResolvedValueOnce(PLAN_6M);

        const res = await service.settleInvoicePaid(
          'inv-1',
          evidence({ capturedMinorUnits: 54000 }),
        );

        expect(res.outcome).toBe('settled');
        expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
        expect(sub.starts_at).toEqual(oldEnd);
        expect(sub.ends_at.toISOString()).toBe('2027-05-18T00:00:00.000Z');
        expect(sub.grace_started_at).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });

    it('a replayed webhook for the paid 6-month renewal does not extend the term a second time', async () => {
      const paidEnd = new Date('2027-05-18T00:00:00.000Z');
      const inv = invoice({
        kind: SubscriptionInvoiceKind.RENEWAL,
        target_plan_id: 'plan-6m',
        status: InvoiceStatus.PAID,
        webhook_event_id: 'tap:chg_1:CAPTURED',
        provider_reference: 'chg_1',
      });
      const sub = subscription({
        status: SubscriptionStatus.ACTIVE,
        plan: PLAN_6M,
        ends_at: paidEnd,
      });
      arrange(inv, sub);

      const res = await service.settleInvoicePaid('inv-1', evidence());

      expect(res.outcome).toBe('already_paid');
      expect(sub.ends_at).toEqual(paidEnd);
      expect(subRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('plan-fit re-check: a payment whose plan no longer fits is held', () => {
    const over = () =>
      planFit.exceeded.mockResolvedValue([{ resource: 'branches' }]);

    it.each([
      [SubscriptionInvoiceKind.INITIAL, SubscriptionStatus.PENDING_PAYMENT],
      [
        SubscriptionInvoiceKind.REACTIVATION,
        SubscriptionStatus.PENDING_PAYMENT,
      ],
      [SubscriptionInvoiceKind.UPGRADE, SubscriptionStatus.ACTIVE],
    ])('%s: booked as PAID and held, nothing applied', async (kind, status) => {
      over();
      const inv = invoice({ kind }) as ReturnType<typeof invoice> & {
        held_at?: Date | null;
      };
      const sub = subscription({ status });
      arrange(inv, sub);

      const res = await service.settleInvoicePaid('inv-1', evidence());

      expect(res.outcome).toBe('settled_unapplied');
      expect(inv.status).toBe(InvoiceStatus.PAID);
      expect(inv.held_at).toBeInstanceOf(Date);
      expect(sub.status).toBe(status);
      expect(subRepo.save).not.toHaveBeenCalled();
      expect(access.invalidate).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      // not a discrepancy for an operator, and the clinic still gets a receipt
      expect(exceptions.raiseQuietly).not.toHaveBeenCalled();
      expect(email.sendInvoice).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'subscription.payment_held' }),
      );
    });

    it('locks the tenant first and checks through the same transaction', async () => {
      arrange(invoice(), subscription());
      await service.settleInvoicePaid('inv-1', evidence());

      const lock = manager.query.mock.calls.findIndex(([sql]) =>
        /FROM "tenants".*FOR NO KEY UPDATE/.test(sql as string),
      );
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(manager.query.mock.invocationCallOrder[lock]).toBeLessThan(
        planFit.exceeded.mock.invocationCallOrder[0],
      );
      expect(planFit.exceeded).toHaveBeenCalledWith(TENANT, expect.anything(), {
        manager,
        invoiceId: 'inv-1',
      });
    });

    it('a RENEWAL is never checked', async () => {
      over();
      const sub = subscription({ status: SubscriptionStatus.ACTIVE });
      arrange(
        invoice({
          kind: SubscriptionInvoiceKind.RENEWAL,
          period_start: sub.ends_at,
        }),
        sub,
      );
      const res = await service.settleInvoicePaid('inv-1', evidence());
      expect(res.outcome).toBe('settled');
      expect(planFit.exceeded).not.toHaveBeenCalled();
    });

    const held = (extra: Record<string, unknown> = {}) =>
      ({
        ...invoice({ status: InvoiceStatus.PAID }),
        held_at: new Date(),
        ...extra,
      }) as ReturnType<typeof invoice> & { held_at: Date | null };

    it('applyHeldInvoice: applies once it fits, clears the mark and announces it', async () => {
      const inv = held();
      const sub = subscription();
      arrange(inv, sub);

      await expect(service.applyHeldInvoice(TENANT, 'inv-1')).resolves.toBe(
        'applied',
      );
      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      expect(inv.held_at).toBeNull();
      expect(access.invalidate).toHaveBeenCalledWith(TENANT);
      expect(emitted(SubscriptionActivatedEvent)).toHaveLength(1);
      expect(email.sendInvoice).not.toHaveBeenCalled();
      expect(invoiceRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'inv-1', tenant_id: TENANT },
        lock: { mode: 'pessimistic_write' },
      });
    });

    it('applyHeldInvoice: still over, so it stays held', async () => {
      over();
      const inv = held();
      const sub = subscription();
      arrange(inv, sub);

      await expect(service.applyHeldInvoice(TENANT, 'inv-1')).resolves.toBe(
        'misfit',
      );
      expect(inv.held_at).toBeInstanceOf(Date);
      expect(sub.status).toBe(SubscriptionStatus.PENDING_PAYMENT);
      expect(invoiceRepo.save).not.toHaveBeenCalled();
    });

    it.each([
      ['not held', { held_at: null }],
      ['being refunded', { refund_requested_at: new Date() }],
      ['refunded', { status: InvoiceStatus.REFUNDED }],
    ])('applyHeldInvoice: an invoice %s is not applied', async (_n, extra) => {
      arrange(held(extra), subscription());
      await expect(service.applyHeldInvoice(TENANT, 'inv-1')).resolves.toBe(
        'not_held',
      );
      expect(subRepo.save).not.toHaveBeenCalled();
    });
  });
});
