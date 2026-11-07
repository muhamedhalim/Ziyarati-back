import { inFlightPaymentWindowMinutes } from './payment-status-sql';

describe('inFlightPaymentWindowMinutes (IDM-17)', () => {
  const original = process.env.TAP_CHARGE_EXPIRY_MINUTES;
  afterEach(() => {
    if (original === undefined) delete process.env.TAP_CHARGE_EXPIRY_MINUTES;
    else process.env.TAP_CHARGE_EXPIRY_MINUTES = original;
  });

  it('defaults to 30 (Tap default) when unset or blank', () => {
    delete process.env.TAP_CHARGE_EXPIRY_MINUTES;
    expect(inFlightPaymentWindowMinutes()).toBe(30);
    process.env.TAP_CHARGE_EXPIRY_MINUTES = '  ';
    expect(inFlightPaymentWindowMinutes()).toBe(30);
  });

  it('follows the configured payable window, so a payer is never cut off', () => {
    process.env.TAP_CHARGE_EXPIRY_MINUTES = '60';
    expect(inFlightPaymentWindowMinutes()).toBe(60);
    process.env.TAP_CHARGE_EXPIRY_MINUTES = '45';
    expect(inFlightPaymentWindowMinutes()).toBe(45);
  });

  it('clamps to Tap\'s 5-60 range and ignores garbage (always a safe integer for SQL)', () => {
    process.env.TAP_CHARGE_EXPIRY_MINUTES = '500';
    expect(inFlightPaymentWindowMinutes()).toBe(60);
    process.env.TAP_CHARGE_EXPIRY_MINUTES = '1';
    expect(inFlightPaymentWindowMinutes()).toBe(5);
    process.env.TAP_CHARGE_EXPIRY_MINUTES = "30'; DROP TABLE x;--";
    expect(inFlightPaymentWindowMinutes()).toBe(30);
  });
});
