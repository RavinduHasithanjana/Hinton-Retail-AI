import { describe, expect, it } from 'vitest';
import {
  addMoney,
  subtractMoney,
  multiplyQtyPrice,
  applyPercent,
  compareMoney,
  isZero,
  isMoney,
  formatMoney,
  MoneyFormatError,
} from '@hinton/shared-utils';
import { businessDateString, businessDayRange, formatBusinessDateTime } from '@hinton/shared-utils';

describe('money helpers (decimal-safe)', () => {
  it('adds and subtracts exactly', () => {
    expect(addMoney('10.10', '0.20')).toBe('10.30');
    expect(addMoney('0.01', '0.02')).toBe('0.03');
    expect(subtractMoney('100.00', '33.33')).toBe('66.67');
    expect(subtractMoney('10.00', '10.00')).toBe('0.00');
    expect(addMoney('-5.00', '5.00')).toBe('0.00');
  });

  it('never produces float artifacts', () => {
    // 0.1 + 0.2 in floats is 0.30000000000000004; here it must be exact.
    expect(addMoney('0.10', '0.20')).toBe('0.30');
  });

  it('multiplies quantity by price with half-up rounding', () => {
    expect(multiplyQtyPrice('3', '12.50')).toBe('37.50');
    expect(multiplyQtyPrice('0.5', '250.00')).toBe('125.00');
    expect(multiplyQtyPrice('2.25', '100.00')).toBe('225.00');
    // 12.345 * 10.00 → 123.45 (exactly representable)
    expect(multiplyQtyPrice('12.345', '10.00')).toBe('123.45');
    // half-up: 0.001 * 100.00 = 0.10 → at 10^6 scale = 100000 + 5000 = 105000/10000 = 10.5 minor → '0.11'? compute: qty 0.001 = qScaled 10; price 100.00 = 10000 minor; product = 100000 (scale 10^6); +half 5000 = 105000; /10000 = 10.5 → truncated to 10 minor = '0.10'
    expect(multiplyQtyPrice('0.001', '100.00')).toBe('0.10');
  });

  it('applies percentages with half-up rounding', () => {
    expect(applyPercent('1000.00', '10')).toBe('100.00');
    expect(applyPercent('999.99', '7.5')).toBe('75.00'); // 74.99925 → 75.00
    expect(applyPercent('250.00', '12.5')).toBe('31.25');
    expect(applyPercent('100.00', '0.01')).toBe('0.01'); // 0.01 → exact
  });

  it('compares and validates', () => {
    expect(compareMoney('5.00', '5.00')).toBe(0);
    expect(compareMoney('5.00', '4.99')).toBe(1);
    expect(compareMoney('4.99', '5.00')).toBe(-1);
    expect(isZero('0.00')).toBe(true);
    expect(isMoney('12.34')).toBe(true);
    expect(isMoney('12.345')).toBe(false);
    expect(isMoney('abc')).toBe(false);
  });

  it('rejects malformed input loudly', () => {
    expect(() => addMoney('1.2.3', '1.00')).toThrow(MoneyFormatError);
    expect(() => multiplyQtyPrice('-1', '5.00')).toThrow(MoneyFormatError);
    expect(() => applyPercent('100.00', '12.345')).toThrow(MoneyFormatError); // 3 decimals
    expect(() => applyPercent('100.00', 'abc')).toThrow(MoneyFormatError);
  });

  it('formats for display only', () => {
    expect(formatMoney('1234.56', 'LKR')).toContain('1,234.56');
  });
});

describe('Colombo business-date helpers', () => {
  it('derives the Colombo calendar day from a UTC instant', () => {
    // 2026-11-25 20:30 UTC is already 2026-11-26 02:00 in Colombo (UTC+5:30).
    expect(businessDateString(new Date('2026-11-25T20:30:00Z'))).toBe('2026-11-26');
    // 2026-11-25 02:00 UTC is still 2026-11-25 07:30 in Colombo.
    expect(businessDateString(new Date('2026-11-25T02:00:00Z'))).toBe('2026-11-25');
  });

  it('produces the UTC instant range of a Colombo day', () => {
    const { start, end } = businessDayRange('2026-11-26');
    expect(start.toISOString()).toBe('2026-11-25T18:30:00.000Z'); // 00:00 Colombo
    expect(end.toISOString()).toBe('2026-11-26T18:30:00.000Z'); // next day 00:00 Colombo
  });

  it('formats wall-clock display in Colombo time', () => {
    expect(formatBusinessDateTime('2026-11-26T18:30:00Z')).toContain('26');
  });
});
