import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import {
  CreateResourcePricePackageDto,
  UpdateResourcePricePackageDto,
} from './resource-price-package.dto';
import { CreateResourcePurchaseDto } from './create-resource-purchase.dto';
import { CreateBillingUpgradeRequestDto } from '../../billing-upgrades/dto/create-billing-upgrade-request.dto';

const errors = <T extends object>(cls: new () => T, body: object) =>
  validateSync(plainToInstance(cls, body), { whitelist: true, forbidNonWhitelisted: true });

describe('Add-on DTO validation (2026-11-18)', () => {
  describe('CreateResourcePricePackageDto', () => {
    it('accepts a positive quantity + total price', () => {
      expect(errors(CreateResourcePricePackageDto, { quantity: 1000, totalPriceMinor: 500000, currency: 'EGP' })).toHaveLength(0);
    });

    it.each([
      [{ quantity: 0, totalPriceMinor: 1 }],
      [{ quantity: -1, totalPriceMinor: 1 }],
      [{ quantity: 1.5, totalPriceMinor: 1 }],
      [{ quantity: 1, totalPriceMinor: 0 }],
      [{ quantity: 1, totalPriceMinor: -100 }],
      [{ quantity: 1, totalPriceMinor: 10.5 }],
      [{ quantity: 1, totalPriceMinor: Number.MAX_SAFE_INTEGER + 2 }],
      [{ quantity: 1, totalPriceMinor: 1, currency: 'egp' }],
      [{ quantity: 1, totalPriceMinor: 1, unitPriceMinor: 5 }],
      [{ quantity: 1, totalPriceMinor: 1, itemKey: 'customers' }],
    ])('refuses %j', (body) => {
      expect(errors(CreateResourcePricePackageDto, body).length).toBeGreaterThan(0);
    });
  });

  it('UpdateResourcePricePackageDto refuses a negative price', () => {
    expect(errors(UpdateResourcePricePackageDto, { totalPriceMinor: -1 }).length).toBeGreaterThan(0);
    expect(errors(UpdateResourcePricePackageDto, { totalPriceMinor: 1 })).toHaveLength(0);
  });

  it('CreateResourcePurchaseDto takes a package id only — a client price or quantity is refused', () => {
    const ok = { packageId: '7d3c1d7e-6a52-4c0e-9a39-3b1b51d7a0b1', idempotencyKey: '0b0f6c7a-3f0b-4b9a-9f0b-6b6b8b8b8b8b' };
    expect(errors(CreateResourcePurchaseDto, ok)).toHaveLength(0);
    expect(errors(CreateResourcePurchaseDto, { ...ok, totalMinor: 1 }).length).toBeGreaterThan(0);
    expect(errors(CreateResourcePurchaseDto, { ...ok, quantity: 5 }).length).toBeGreaterThan(0);
  });

  describe('CreateBillingUpgradeRequestDto usage metrics', () => {
    it.each(['AI_TOKENS', 'APPOINTMENTS', 'CAMPAIGNS'])('accepts %s', (usageMetric) => {
      expect(errors(CreateBillingUpgradeRequestDto, { type: 'usage_limit', usageMetric, requestedQuantity: 10 })).toHaveLength(0);
    });

    it('no longer accepts WHATSAPP_MESSAGES (removed add-on)', () => {
      expect(
        errors(CreateBillingUpgradeRequestDto, { type: 'usage_limit', usageMetric: 'WHATSAPP_MESSAGES', requestedQuantity: 10 }).length,
      ).toBeGreaterThan(0);
    });
  });
});
