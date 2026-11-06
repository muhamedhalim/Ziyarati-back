import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { BillingService } from './billing.service';
import { SubscriptionInvoice } from '../../entities/SaaS-Core/SubscriptionInvoice';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import {
  FAILURE_CLASS_TOKENIZATION_UNAVAILABLE,
  PAYMENT_PROVIDER,
} from './payment/payment-provider.interface';
import {
  InvoiceStatus,
  SubscriptionInvoiceKind,
  SubscriptionStatus,
} from '../../entities/enums';
import { InvoiceSettlementService } from './invoice-settlement.service';
import { PaymentMethodService } from './payment-method.service';
import { ErrorCode } from '../../common/errors';
import { chargeClaimFree } from './charge-claim';
import {
  createMockRepository,
  createMockQueryBuilder,
  createMockEntityManager,
  createMockDataSource,
  MockRepository,
  MockDataSource,
  MockEntityManager,
  MockQueryBuilder,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';

describe('BillingService', () => {
  let service: BillingService;
  let invoices: MockRepository;
  let tenants: MockRepository;
  let subscriptions: MockRepository;
  let payment: {
    name: string;
    supportsCheckout: boolean;
    reportsCapturedAmount: boolean;
    checkoutWindowMinutes: number;
    charge: jest.Mock;
    verifyCheckout: jest.Mock;
  };
  let settlement: { settleInvoicePaid: jest.Mock };
  let methods: { resolveForCharge: jest.Mock };
  let dataSource: MockDataSource;
  let manager: MockEntityManager;
  let claimQb: MockQueryBuilder;

  const lockedRepo = () =>
    manager.getRepository(SubscriptionInvoice) as unknown as MockRepository;

  beforeEach(async () => {
    invoices = createMockRepository();
    tenants = createMockRepository();
    subscriptions = createMockRepository();
    // The invoice's subscription exists and is usable unless a test says otherwise.
    subscriptions.findOne.mockResolvedValue({
      id: 'sub1',
      status: SubscriptionStatus.PAST_DUE,
    });
    payment = {
      name: 'tap',
      supportsCheckout: true,
      reportsCapturedAmount: true,
      checkoutWindowMinutes: 30,
      charge: jest.fn(),
      verifyCheckout: jest.fn(),
    };
    settlement = { settleInvoicePaid: jest.fn() };
    methods = { resolveForCharge: jest.fn().mockResolvedValue(null) };
    manager = createMockEntityManager();
    dataSource = createMockDataSource(manager);
    claimQb = createMockQueryBuilder();
    invoices.createQueryBuilder.mockReturnValue(claimQb);

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        BillingService,
        {
          provide: getRepositoryToken(SubscriptionInvoice),
          useValue: invoices,
        },
<<<<<<< HEAD
=======
        { provide: getRepositoryToken(Tenant), useValue: tenants },
        { provide: getRepositoryToken(Subscription), useValue: subscriptions },
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        { provide: PAYMENT_PROVIDER, useValue: payment },
        { provide: DataSource, useValue: dataSource },
        { provide: InvoiceSettlementService, useValue: settlement },
        { provide: PaymentMethodService, useValue: methods },
      ],
    }).compile();
    service = moduleRef.get(BillingService);
  });

  afterEach(() => jest.clearAllMocks());

  it('generates an OPEN invoice with a 2-dp amount', async () => {
    invoices.save.mockImplementationOnce(async (i: any) => i);
    const periodStart = new Date('2026-01-01T00:00:00.000Z');
    const periodEnd = new Date('2026-02-01T00:00:00.000Z');
    const inv = await service.generateInvoice(
      TENANT,
      'sub1',
      99.5,
      periodStart,
      periodEnd,
      'SAR',
    );
    expect(inv).toMatchObject({
      amount: '99.50',
      status: InvoiceStatus.OPEN,
      period_start: periodStart,
      period_end: periodEnd,
      currency: 'SAR',
    });
  });

  // VER-013 (REQ-BILL-013) — only the NOT_FOUND case had coverage; the happy
  // path and the tenant-scoping guarantee itself were unproven.
  describe('getInvoice (VER-013 — REQ-BILL-013)', () => {
    it("returns the invoice when it belongs to the caller's tenant", async () => {
      invoices.findOne.mockResolvedValueOnce({
        id: 'inv1',
        tenant_id: TENANT,
        status: InvoiceStatus.OPEN,
        amount: '99.50',
      });
      const result = await service.getInvoice(TENANT, 'inv1');
      expect(result).toMatchObject({ id: 'inv1', amount: '99.50' });
    });

    it('throws when not found', async () => {
      invoices.findOne.mockResolvedValueOnce(null);
      await expect(service.getInvoice(TENANT, 'x')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });

    it("the query is tenant-scoped by construction — a foreign tenant's invoice id can never be returned", async () => {
      invoices.findOne.mockResolvedValueOnce(null);
      await service
        .getInvoice(TENANT, 'foreign-invoice')
        .catch(() => undefined);
      expect(invoices.findOne).toHaveBeenCalledWith({
        where: { id: 'foreign-invoice', tenant_id: TENANT },
      });
    });
  });

  describe('listInvoices (adjacent to VER-013 — same read path, previously untested)', () => {
    it('is tenant-scoped, newest first', async () => {
      invoices.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.listInvoices(TENANT, { page: 1, limit: 20 } as any);
      expect(invoices.findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenant_id: TENANT },
          order: { issued_at: 'DESC' },
        }),
      );
    });

    it('applies an optional status filter as an additional predicate, not a replacement of the tenant scope', async () => {
      invoices.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.listInvoices(TENANT, {
        status: InvoiceStatus.PAID,
        page: 1,
        limit: 20,
      } as any);
      expect(invoices.findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenant_id: TENANT, status: InvoiceStatus.PAID },
        }),
      );
    });
  });

  describe('payInvoice (atomic charge claim)', () => {
    const claimed = () =>
      claimQb.execute.mockResolvedValueOnce({ affected: 1, raw: [] });
<<<<<<< HEAD
      invoices.findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        amount: '100',
      });
=======
    const openInvoice = (over: Record<string, unknown> = {}) => ({
      id: 'inv1',
      status: InvoiceStatus.OPEN,
      amount: '100',
      currency: 'SAR',
      retry_count: 0,
      ...over,
    });

    it('claims the invoice, charges the provider, and books the capture through the single settle path', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      payment.charge.mockResolvedValueOnce({
        success: true,
        reference: 'gw-ref-1',
      });
<<<<<<< HEAD
      lockedRepo().findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        amount: '100',
=======
      const settledInvoice = {
        ...openInvoice(),
        status: InvoiceStatus.PAID,
        provider_reference: 'gw-ref-1',
      };
      settlement.settleInvoicePaid.mockResolvedValueOnce({
        outcome: 'settled',
        invoice: settledInvoice,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      });

      const res = await service.payInvoice(TENANT, 'inv1');

      expect(res).toBe(settledInvoice);
      expect(settlement.settleInvoicePaid).toHaveBeenCalledWith('inv1', {
        source: 'charge',
        provider: 'tap',
        reference: 'gw-ref-1',
        capturedMinorUnits: undefined,
        capturedCurrency: undefined,
        amountRequired: true, // a real gateway: its capture must be reported and match
        paymentMethodId: undefined,
        savedPaymentMethod: undefined,
      });
      // T079/T081 — the charge uses the INVOICE's own currency (snapshotted
      // at issue time from the platform default), never a hardcoded value.
      expect(payment.charge).toHaveBeenCalledWith(
        expect.objectContaining({ currency: 'SAR' }),
      );
    });

    it("charges the clinic's saved card and records which one", async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice({ retry_count: 2 }));
      const ref = {
        customerId: 'cus_1',
        cardId: 'card_1',
        agreementId: 'agr_1',
      };
      methods.resolveForCharge.mockResolvedValueOnce({ id: 'pm-1', ref });
      payment.charge.mockResolvedValueOnce({
        success: true,
        reference: 'gw-1',
      });
      settlement.settleInvoicePaid.mockResolvedValueOnce({
        outcome: 'settled',
        invoice: { id: 'inv1', status: InvoiceStatus.PAID },
      });

      await service.payInvoice(TENANT, 'inv1');

      expect(methods.resolveForCharge).toHaveBeenCalledWith(TENANT);
      expect(payment.charge).toHaveBeenCalledWith(
        expect.objectContaining({ paymentMethod: ref, attempt: 2 }),
      );
      expect(settlement.settleInvoicePaid).toHaveBeenCalledWith(
        'inv1',
        expect.objectContaining({ paymentMethodId: 'pm-1' }),
      );
    });

    it('falls back to a synthetic reference when a provider reports success without one', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
      payment.charge.mockResolvedValueOnce({ success: true });
      settlement.settleInvoicePaid.mockResolvedValueOnce({
        outcome: 'settled',
        invoice: { id: 'inv1', status: InvoiceStatus.PAID },
      });
      await service.payInvoice(TENANT, 'inv1');
      expect(settlement.settleInvoicePaid).toHaveBeenCalledWith(
        'inv1',
        expect.objectContaining({ reference: 'tap:inv1' }),
      );
    });

    it('returns the invoice untouched when the settle path says it was already paid (idempotent)', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
      payment.charge.mockResolvedValueOnce({
        success: true,
        reference: 'gw-ref-2',
      });
      const alreadyPaid = {
        id: 'inv1',
        status: InvoiceStatus.PAID,
        provider_reference: 'gw-ref-1',
      };
      settlement.settleInvoicePaid.mockResolvedValueOnce({
        outcome: 'already_paid',
        invoice: alreadyPaid,
      });
      expect(await service.payInvoice(TENANT, 'inv1')).toBe(alreadyPaid);
    });

    it('answers 409 when the capture cannot be booked (invoice voided under the charge) — the settle path raised the ALERT', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
      payment.charge.mockResolvedValueOnce({
        success: true,
        reference: 'gw-ref-1',
      });
      settlement.settleInvoicePaid.mockResolvedValueOnce({
        outcome: 'rejected',
        reason: 'invoice_void',
        invoice: { id: 'inv1', status: InvoiceStatus.VOID },
      });
      await expect(service.payInvoice(TENANT, 'inv1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    });

    it('rejects an already-paid invoice (409, no charge attempted)', async () => {
      claimQb.execute.mockResolvedValueOnce({ affected: 0, raw: [] });
      invoices.findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.PAID,
      });
      await expect(service.payInvoice(TENANT, 'inv1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
      expect(payment.charge).not.toHaveBeenCalled();
    });

    it('rejects a void/refunded invoice with 422 (no charge attempted)', async () => {
      claimQb.execute.mockResolvedValueOnce({ affected: 0, raw: [] });
      invoices.findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.VOID,
      });
      await expect(service.payInvoice(TENANT, 'inv1')).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
      expect(payment.charge).not.toHaveBeenCalled();
    });

    it('returns 409 when another charge attempt holds a fresh claim (double-charge protection)', async () => {
      claimQb.execute.mockResolvedValueOnce({ affected: 0, raw: [] });
      invoices.findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        charge_started_at: new Date(),
      });
      await expect(service.payInvoice(TENANT, 'inv1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
<<<<<<< HEAD
=======
        message: expect.stringContaining('already in progress'),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      });
      expect(payment.charge).not.toHaveBeenCalled();
    });

<<<<<<< HEAD
    it('surfaces a provider decline as 422, records the reason, and releases the claim', async () => {
      claimQb.execute.mockResolvedValueOnce({ affected: 1, raw: [] });
      invoices.findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        amount: '100',
      });
      payment.charge.mockResolvedValueOnce({
        success: false,
        failureReason: 'card declined',
      });
      const locked: any = {
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        amount: '100',
        charge_started_at: new Date(),
      };
      lockedRepo().findOne.mockResolvedValueOnce(locked);

      await expect(service.payInvoice(TENANT, 'inv1')).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
      expect(locked.failure_reason).toBe('card declined');
      expect(locked.charge_started_at).toBeNull();
      expect(lockedRepo().save).toHaveBeenCalledWith(locked);
    });

    it('is idempotent: an invoice already PAID at finalize is returned untouched', async () => {
      claimQb.execute.mockResolvedValueOnce({ affected: 1, raw: [] });
      invoices.findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        amount: '100',
      });
      payment.charge.mockResolvedValueOnce({
        success: true,
        reference: 'gw-ref-2',
      });
      const alreadyPaid = {
        id: 'inv1',
        status: InvoiceStatus.PAID,
        provider_reference: 'gw-ref-1',
      };
=======
    it('returns 409 — and says why — when the clinic has a hosted checkout open (never double-captured by the renewal job)', async () => {
      claimQb.execute.mockResolvedValueOnce({ affected: 0, raw: [] });
      invoices.findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        checkout_started_at: new Date(),
      });
      await expect(service.payInvoice(TENANT, 'inv1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        message: expect.stringContaining('checkout'),
      });
      expect(payment.charge).not.toHaveBeenCalled();
    });

    it('the claim itself refuses an invoice whose hosted checkout is younger than the checkout window', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
      payment.charge.mockResolvedValueOnce({
        success: false,
        failureReason: 'x',
      });
      lockedRepo().findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.OPEN,
      });
      await service.payInvoice(TENANT, 'inv1').catch(() => undefined);

      const predicates = claimQb.andWhere.mock.calls.map((c: unknown[]) =>
        String(c[0]),
      );
      expect(
        predicates.some((p: string) =>
          p.includes('checkout_started_at IS NULL OR checkout_started_at <'),
        ),
      ).toBe(true);
      const params = claimQb.andWhere.mock.calls.find((c: unknown[]) =>
        String(c[0]).includes('checkout_started_at'),
      )![1] as { checkoutStaleBefore: Date };
      const windowMs = Date.now() - params.checkoutStaleBefore.getTime();
      expect(windowMs).toBeGreaterThanOrEqual(29 * 60_000);
      expect(windowMs).toBeLessThan(31 * 60_000);
    });

    it('surfaces a provider decline as 422, records the reason and class, and releases the claim', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
      payment.charge.mockResolvedValueOnce({
        success: false,
        failureReason: 'card declined',
        failureClass: FAILURE_CLASS_TOKENIZATION_UNAVAILABLE,
      });
      const locked: any = {
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        amount: '100',
        charge_started_at: new Date(),
      };
      lockedRepo().findOne.mockResolvedValueOnce(locked);

      await expect(service.payInvoice(TENANT, 'inv1')).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
      expect(locked.failure_reason).toBe('card declined');
      expect(locked.failure_class).toBe(FAILURE_CLASS_TOKENIZATION_UNAVAILABLE);
      expect(locked.charge_started_at).toBeNull();
      expect(lockedRepo().save).toHaveBeenCalledWith(locked);
      expect(settlement.settleInvoicePaid).not.toHaveBeenCalled();
    });

    it('a decline whose invoice turned PAID meanwhile is returned untouched (idempotent finalize)', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
      payment.charge.mockResolvedValueOnce({
        success: false,
        failureReason: 'late',
      });
      const alreadyPaid = { id: 'inv1', status: InvoiceStatus.PAID };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      lockedRepo().findOne.mockResolvedValueOnce(alreadyPaid);

      expect(await service.payInvoice(TENANT, 'inv1')).toBe(alreadyPaid);
      expect(lockedRepo().save).not.toHaveBeenCalled();
    });

    it('PENDING with a charge id: keeps the claim, remembers the charge, returns the OPEN invoice, throws nothing', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
      payment.charge.mockResolvedValueOnce({
        success: false,
        status: 'pending',
        reference: 'chg_pending_1',
      });
      const locked: any = {
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        charge_started_at: new Date(),
        checkout_charge_id: null,
      };
      lockedRepo().findOne.mockResolvedValueOnce(locked);
      lockedRepo().save.mockImplementationOnce(async (i: any) => i);

      const res = await service.payInvoice(TENANT, 'inv1');

      expect(res.status).toBe(InvoiceStatus.OPEN);
      expect(locked.charge_started_at).toBeInstanceOf(Date); // claim KEPT — reconcile/webhook settles it
      expect(locked.checkout_charge_id).toBe('chg_pending_1');
      expect(locked.failure_reason ?? null).toBeNull(); // not a decline
      expect(settlement.settleInvoicePaid).not.toHaveBeenCalled();
    });

    it('passes the provider-reported capture to the settle path, which checks it against the invoice', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
      payment.charge.mockResolvedValueOnce({
        success: true,
        status: 'paid',
        reference: 'gw-ref-9',
        capturedMinorUnits: 10000,
        capturedCurrency: 'SAR',
      });
      settlement.settleInvoicePaid.mockResolvedValueOnce({
        outcome: 'settled',
        invoice: { ...openInvoice(), status: InvoiceStatus.PAID },
      });

      await service.payInvoice(TENANT, 'inv1');

      expect(settlement.settleInvoicePaid).toHaveBeenCalledWith(
        'inv1',
        expect.objectContaining({
          capturedMinorUnits: 10000,
          capturedCurrency: 'SAR',
          amountRequired: true,
        }),
      );
    });

    it('money captured but REFUSED by the settle path (amount mismatch): 409, and the charge id is kept so the claim stays an unresolved charge', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
      payment.charge.mockResolvedValueOnce({
        success: true,
        status: 'paid',
        reference: 'gw-ref-9',
      });
      settlement.settleInvoicePaid.mockResolvedValueOnce({
        outcome: 'rejected',
        reason: 'amount_mismatch',
        invoice: openInvoice(),
      });

      await expect(service.payInvoice(TENANT, 'inv1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
      expect(invoices.update).toHaveBeenCalledWith(
        { id: 'inv1' },
        { checkout_charge_id: 'gw-ref-9' },
      );
    });

    it.each([
      ['cancelled', { id: 'sub1', status: SubscriptionStatus.CANCELLED }],
      ['suspended', { id: 'sub1', status: SubscriptionStatus.SUSPENDED }],
      ['missing / soft-deleted', null],
    ])(
      'refuses to charge an invoice of a %s subscription: 409, the claim is handed back, the provider is never called (D5)',
      async (_l, sub) => {
        claimed();
        invoices.findOne.mockResolvedValueOnce(openInvoice());
        subscriptions.findOne.mockResolvedValueOnce(sub);

        await expect(service.payInvoice(TENANT, 'inv1')).rejects.toMatchObject({
          code: ErrorCode.CONFLICT,
        });

        expect(payment.charge).not.toHaveBeenCalled();
        expect(invoices.update).toHaveBeenCalledWith(
          { id: 'inv1' },
          { charge_started_at: null },
        );
      },
    );

    it('PENDING with no charge id: the claim is KEPT (the sweep looks the charge up by the invoice reference — it is never dropped)', async () => {
      claimed();
      invoices.findOne.mockResolvedValueOnce(openInvoice());
      payment.charge.mockResolvedValueOnce({
        success: false,
        status: 'pending',
      });
      const locked: any = {
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        charge_started_at: new Date(),
      };
      lockedRepo().findOne.mockResolvedValueOnce(locked);
      lockedRepo().save.mockImplementationOnce(async (i: any) => i);

      const res = await service.payInvoice(TENANT, 'inv1');

      expect(res.status).toBe(InvoiceStatus.OPEN);
      expect(locked.charge_started_at).toBeInstanceOf(Date);
      expect(locked.checkout_charge_id).toBeUndefined();
      expect(locked.failure_reason ?? null).toBeNull();
    });
  });

  describe('Tap migration helpers (Phase 3)', () => {
    it('generateInvoice stamps kind / target plan / provider, and leaves them NULL for a legacy caller', async () => {
      invoices.save.mockImplementation(async (i: any) => i);
      const t = new Date('2026-01-01T00:00:00.000Z');
      const withExtra = await service.generateInvoice(
        TENANT,
        's',
        10,
        t,
        t,
        'SAR',
        InvoiceStatus.OPEN,
        {
          kind: SubscriptionInvoiceKind.UPGRADE,
          targetPlanId: 'plan-2',
          provider: 'tap',
        },
      );
      expect(withExtra).toMatchObject({
        kind: 'UPGRADE',
        target_plan_id: 'plan-2',
        provider: 'tap',
      });

      const legacy = await service.generateInvoice(
        TENANT,
        's',
        10,
        t,
        t,
        'SAR',
      );
      expect(legacy).toMatchObject({
        kind: null,
        target_plan_id: null,
        provider: null,
      });
    });

    it('exposes whether the bound provider can take a checkout, and its name', () => {
      expect(service.supportsCheckout).toBe(true);
      expect(service.providerName).toBe('tap');
    });

    it('voidOpenInvoices voids only OPEN invoices of ONE subscription and reports how many', async () => {
      const qb = createMockQueryBuilder();
      qb.execute.mockResolvedValueOnce({ affected: 2, raw: [] });
      invoices.createQueryBuilder.mockReturnValueOnce(qb);

      const n = await service.voidOpenInvoices('sub-1', 'Superseded');

      expect(n).toBe(2);
      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: InvoiceStatus.VOID,
          failure_reason: 'Superseded',
        }),
      );
      expect(qb.where).toHaveBeenCalledWith(
        'subscription_id = :subscriptionId',
        { subscriptionId: 'sub-1' },
      );
      expect(qb.andWhere).toHaveBeenCalledWith('status = :open', {
        open: InvoiceStatus.OPEN,
      });
    });

    it('voidSupersededOpenInvoices touches only legacy/upgrade invoices that nobody is paying right now', async () => {
      const qb = createMockQueryBuilder();
      qb.execute.mockResolvedValueOnce({ affected: 1, raw: [] });
      invoices.createQueryBuilder.mockReturnValueOnce(qb);

      await service.voidSupersededOpenInvoices(
        'sub-1',
        'Superseded by renewal',
      );

      const predicates = qb.andWhere.mock.calls.map((c: unknown[]) =>
        String(c[0]),
      );
      expect(predicates).toEqual(
        expect.arrayContaining([
          'status = :open',
          '(kind IS NULL OR kind = :upgrade)',
          expect.stringContaining('charge_started_at'),
          expect.stringContaining('checkout_started_at'),
        ]),
      );
      // a RENEWAL / INITIAL / REACTIVATION invoice is never in that set
      const kindParams = qb.andWhere.mock.calls.find((c: unknown[]) =>
        String(c[0]).includes('kind'),
      )![1];
      expect(kindParams).toEqual({ upgrade: SubscriptionInvoiceKind.UPGRADE });
    });

    it("voidSupersededOpenInvoices 'renewal' scope voids only the unpaid RENEWAL invoice, under the same not-being-paid guards", async () => {
      const qb = createMockQueryBuilder();
      qb.execute.mockResolvedValueOnce({ affected: 1, raw: [] });
      invoices.createQueryBuilder.mockReturnValueOnce(qb);

      await expect(
        service.voidSupersededOpenInvoices(
          'sub-1',
          'Cancelled at period end',
          'renewal',
        ),
      ).resolves.toBe(1);

      const calls = qb.andWhere.mock.calls as unknown[][];
      const kind = calls.find((c) => String(c[0]).includes('kind'))!;
      expect(kind[0]).toBe('kind = :renewal');
      expect(kind[1]).toEqual({ renewal: SubscriptionInvoiceKind.RENEWAL });
      const predicates = calls.map((c) => String(c[0]));
      expect(predicates).toEqual(
        expect.arrayContaining([
          'status = :open',
          expect.stringContaining('charge_started_at'),
          expect.stringContaining('checkout_started_at'),
        ]),
      );
    });

    it("findOpenInvoice looks up the subscription's single OPEN invoice", async () => {
      invoices.findOne.mockResolvedValueOnce({ id: 'inv-9' });
      expect(await service.findOpenInvoice('sub-1')).toEqual({ id: 'inv-9' });
      expect(invoices.findOne).toHaveBeenCalledWith({
        where: { subscription_id: 'sub-1', status: InvoiceStatus.OPEN },
      });
    });

    it('isPaymentInFlight: a fresh claim or an open checkout counts; stale or absent ones do not', () => {
      const now = Date.now();
      const mins = (m: number) => new Date(now - m * 60_000);
      expect(
        service.isPaymentInFlight({ charge_started_at: mins(2) } as any, now),
      ).toBe(true);
      expect(
        service.isPaymentInFlight(
          { checkout_started_at: mins(10) } as any,
          now,
        ),
      ).toBe(true);
      expect(
        service.isPaymentInFlight({ charge_started_at: mins(11) } as any, now),
      ).toBe(false);
      expect(
        service.isPaymentInFlight(
          { checkout_started_at: mins(31) } as any,
          now,
        ),
      ).toBe(false);
      expect(service.isPaymentInFlight({} as any, now)).toBe(false);
    });

    it('isPaymentInFlight: an UNRESOLVED charge (id known, or too old to retry) counts however stale the claim is', () => {
      const now = Date.now();
      const mins = (m: number) => new Date(now - m * 60_000);
      expect(
        service.isPaymentInFlight(
          { charge_started_at: mins(180), checkout_charge_id: 'chg_1' } as any,
          now,
        ),
      ).toBe(true);
      expect(
        service.isPaymentInFlight(
          { charge_started_at: mins(21 * 60) } as any,
          now,
        ),
      ).toBe(true);
    });

    it('the atomic claim takes the slot (clears a dead checkout id) and uses the shared claim rules', async () => {
      claimQb.execute.mockResolvedValueOnce({ affected: 1, raw: [] });
      invoices.findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.OPEN,
        amount: '100',
        currency: 'SAR',
        retry_count: 0,
      });
      payment.charge.mockResolvedValueOnce({
        success: false,
        status: 'pending',
      });
      lockedRepo().findOne.mockResolvedValueOnce({
        id: 'inv1',
        status: InvoiceStatus.OPEN,
      });
      lockedRepo().save.mockImplementationOnce(async (i: any) => i);

      await service.payInvoice(TENANT, 'inv1');

      expect(claimQb.set).toHaveBeenCalledWith(
        expect.objectContaining({ checkout_charge_id: null }),
      );
      const predicates = claimQb.andWhere.mock.calls.map((c: unknown[]) =>
        String(c[0]),
      );
      expect(predicates).toContain(chargeClaimFree().sql);
    });

    it('settleInvoicePaid delegates to the settle service unchanged', async () => {
      settlement.settleInvoicePaid.mockResolvedValueOnce({
        outcome: 'settled',
        invoice: null,
      });
      const evidence = {
        source: 'webhook',
        provider: 'tap',
        reference: 'chg_1',
      } as const;
      await service.settleInvoicePaid('inv-1', evidence);
      expect(settlement.settleInvoicePaid).toHaveBeenCalledWith(
        'inv-1',
        evidence,
      );
    });
  });

  describe('reconcileHostedCheckout — the provider decides what an open checkout means', () => {
    const hosted = (over: Record<string, unknown> = {}) => ({
      id: 'inv1',
      tenant_id: TENANT,
      status: InvoiceStatus.OPEN,
      amount: '200.00',
      currency: 'SAR',
      checkout_charge_id: 'chg_1',
      checkout_started_at: new Date(),
      charge_started_at: null,
      ...over,
    });

    it('nothing to ask without a hosted charge id', async () => {
      const res = await service.reconcileHostedCheckout(
        hosted({ checkout_charge_id: null }) as any,
      );
      expect(res).toBe('none');
      expect(payment.verifyCheckout).not.toHaveBeenCalled();
    });

    it('a merchant-initiated claim is left to the reconciliation sweep', async () => {
      const res = await service.reconcileHostedCheckout(
        hosted({ charge_started_at: new Date() }) as any,
      );
      expect(res).toBe('none');
      expect(payment.verifyCheckout).not.toHaveBeenCalled();
    });

    it('CAPTURED: booked through the one settle path with the captured amount (never voided)', async () => {
      payment.verifyCheckout.mockResolvedValueOnce({
        status: 'paid',
        invoiceId: 'inv1',
        capturedMinorUnits: 20000,
        capturedCurrency: 'SAR',
      });
      settlement.settleInvoicePaid.mockResolvedValueOnce({
        outcome: 'settled',
      });

      const res = await service.reconcileHostedCheckout(hosted() as any);

      expect(res).toBe('paid');
      expect(settlement.settleInvoicePaid).toHaveBeenCalledWith('inv1', {
        source: 'checkout_verify',
        provider: 'tap',
        reference: 'chg_1',
        capturedMinorUnits: 20000,
        capturedCurrency: 'SAR',
        amountRequired: true,
        savedPaymentMethod: undefined,
      });
      expect(claimQb.execute).not.toHaveBeenCalled();
    });

    it('a capture the settle path REJECTS (amount mismatch …) stays blocking for manual review', async () => {
      payment.verifyCheckout.mockResolvedValueOnce({
        status: 'paid',
        invoiceId: 'inv1',
        capturedMinorUnits: 1,
        capturedCurrency: 'SAR',
      });
      settlement.settleInvoicePaid.mockResolvedValueOnce({
        outcome: 'rejected',
        reason: 'amount_mismatch',
      });
      expect(await service.reconcileHostedCheckout(hosted() as any)).toBe(
        'pending',
      );
    });

    it.each([
      ['FAILED', { status: 'failed' }],
      ['unknown to the provider', { status: 'unknown', notFound: true }],
    ])(
      '%s: the dead checkout is cleared (guarded on the same charge id)',
      async (_l, v) => {
        payment.verifyCheckout.mockResolvedValueOnce(v);
        const inv = hosted();

        const res = await service.reconcileHostedCheckout(inv as any);

        expect(res).toBe('cleared');
        expect(inv.checkout_started_at).toBeNull();
        expect(claimQb.set).toHaveBeenCalledWith({ checkout_started_at: null });
        expect(claimQb.where).toHaveBeenCalledWith(
          'id = :id AND checkout_charge_id = :chargeId',
          { id: 'inv1', chargeId: 'chg_1' },
        );
        expect(settlement.settleInvoicePaid).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['still PENDING on the hosted page', { status: 'pending' }],
      ['the gateway cannot be reached', { status: 'unknown' }],
      [
        'a charge echoing ANOTHER invoice',
        { status: 'paid', invoiceId: 'inv-other' },
      ],
    ])(
      '%s: treated as in flight — nothing is settled or cleared',
      async (_l, v) => {
        payment.verifyCheckout.mockResolvedValueOnce(v);
        expect(await service.reconcileHostedCheckout(hosted() as any)).toBe(
          'pending',
        );
        expect(settlement.settleInvoicePaid).not.toHaveBeenCalled();
        expect(claimQb.execute).not.toHaveBeenCalled();
      },
    );

    it('a hosted page still INITIATED inside its payable window keeps blocking', async () => {
      payment.verifyCheckout.mockResolvedValueOnce({
        status: 'pending',
        redirectUrl: 'https://tap.test/pay',
      });
      expect(await service.reconcileHostedCheckout(hosted() as any)).toBe(
        'pending',
      );
    });

    it('a hosted page still INITIATED PAST its payable window is dead — it no longer blocks forever', async () => {
      payment.verifyCheckout.mockResolvedValueOnce({
        status: 'pending',
        redirectUrl: 'https://tap.test/pay',
      });
      const inv = hosted({
        checkout_started_at: new Date(Date.now() - 2 * 3_600_000),
      });
      expect(await service.reconcileHostedCheckout(inv as any)).toBe('cleared');
      expect(inv.checkout_started_at).toBeNull();
    });

    it('a pending answer with NO page (captured but unbookable) blocks even past the window', async () => {
      payment.verifyCheckout.mockResolvedValueOnce({ status: 'pending' });
      const inv = hosted({
        checkout_started_at: new Date(Date.now() - 2 * 3_600_000),
      });
      expect(await service.reconcileHostedCheckout(inv as any)).toBe('pending');
    });
  });

  describe('listTokenizationDeclines (T089 — FR-B005e)', () => {
    it('returns the affected clinics with their retry state, newest-due first', async () => {
      invoices.find.mockResolvedValueOnce([
        {
          id: 'inv1',
          tenant_id: 'tenant-a',
          subscription_id: 'sub-a',
          amount: '99.00',
          retry_count: 2,
          next_retry_at: new Date('2026-09-01T00:00:00.000Z'),
        },
        {
          id: 'inv2',
          tenant_id: 'tenant-b',
          subscription_id: 'sub-b',
          amount: '49.00',
          retry_count: 1,
          next_retry_at: new Date('2026-09-05T00:00:00.000Z'),
        },
      ]);
      tenants.find.mockResolvedValueOnce([
        { id: 'tenant-a', name: 'Clinic A' },
        { id: 'tenant-b', name: 'Clinic B' },
      ]);

      const result = await service.listTokenizationDeclines();

      expect(invoices.find).toHaveBeenCalledWith({
        where: {
          status: InvoiceStatus.OPEN,
          failure_class: FAILURE_CLASS_TOKENIZATION_UNAVAILABLE,
        },
        order: { next_retry_at: 'ASC' },
      });
      expect(result).toEqual([
        {
          tenantId: 'tenant-a',
          tenantName: 'Clinic A',
          invoiceId: 'inv1',
          subscriptionId: 'sub-a',
          amount: '99.00',
          retryCount: 2,
          nextRetryAt: new Date('2026-09-01T00:00:00.000Z'),
        },
        {
          tenantId: 'tenant-b',
          tenantName: 'Clinic B',
          invoiceId: 'inv2',
          subscriptionId: 'sub-b',
          amount: '49.00',
          retryCount: 1,
          nextRetryAt: new Date('2026-09-05T00:00:00.000Z'),
        },
      ]);
    });

    it('never confuses an ordinary decline with a tokenization decline — the query filters on the exact failure_class', async () => {
      invoices.find.mockResolvedValueOnce([]);
      const result = await service.listTokenizationDeclines();
      expect(result).toEqual([]);
      expect(tenants.find).not.toHaveBeenCalled();
    });
  });

  it('getSummary aggregates invoices by status', async () => {
    const qb = createMockQueryBuilder();
    qb.getRawMany.mockResolvedValueOnce([
      { status: InvoiceStatus.PAID, count: '2', total: '200' },
      { status: InvoiceStatus.OPEN, count: '1', total: '50' },
    ]);
    invoices.createQueryBuilder.mockReturnValueOnce(qb);
    const summary = await service.getSummary(TENANT);
    expect(summary.totalInvoices).toBe(3);
    expect(summary.totalPaid).toBe(200);
    expect(summary.totalOutstanding).toBe(50);
  });
});
