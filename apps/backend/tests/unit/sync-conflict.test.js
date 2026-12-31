import { describe, expect, it } from 'vitest';
import {
  computeCurrentBillTotal,
  findPriceDrifts,
} from '../../src/modules/sync/sync-module.js';

describe('Offline sync conflict detection (pure helpers)', () => {
  const products = new Map([
    [
      'p1',
      {
        id: 'p1',
        sku: 'CEM-50-LANWA',
        name: 'Lanwa Cement 50kg',
        retail_price: '1500.00',
        wholesale_price: '1460.00',
        contractor_price: '1450.00',
        tax_rate: '0',
      },
    ],
    [
      'p2',
      {
        id: 'p2',
        sku: 'BRICK-RED',
        name: 'Red Clay Brick',
        retail_price: '18.00',
        wholesale_price: '16.50',
        contractor_price: '17.00',
        tax_rate: '10',
      },
    ],
  ]);

  it('returns empty array when offline snapshot prices match live server prices', () => {
    const drifts = findPriceDrifts(
      [
        { productId: 'p1', qty: '5', expectedUnitPrice: '1500.00' },
        { productId: 'p2', qty: '100', expectedUnitPrice: '18.00' },
      ],
      products,
      'retail_price',
    );
    expect(drifts).toHaveLength(0);
  });

  it('flags exact product price drift when price changed while terminal was offline', () => {
    const drifts = findPriceDrifts(
      [
        { productId: 'p1', qty: '4', expectedUnitPrice: '1450.00' }, // server moved to 1500.00
        { productId: 'p2', qty: '100', expectedUnitPrice: '18.00' },
      ],
      products,
      'retail_price',
    );
    expect(drifts).toHaveLength(1);
    expect(drifts[0]).toMatchObject({
      sku: 'CEM-50-LANWA',
      offlinePrice: '1450.00',
      currentPrice: '1500.00',
      qty: '4',
    });
  });

  it('computes exact current-server bill total with item discounts, tax and invoice discount', () => {
    const total = computeCurrentBillTotal(
      [
        { productId: 'p1', qty: '2', discountPct: 0, expectedUnitPrice: '1450.00' },   // 3000.00
        { productId: 'p2', qty: '100', discountPct: 10, expectedUnitPrice: '18.00' }, // 1800 - 180 = 1620 + 10% tax 162 = 1782.00
      ],
      products,
      'retail_price',
      '82.00',
      '100.00',
    );
    // 3000 + 1782 + 100 - 82 = 4800.00
    expect(total).toBe('4800.00');
  });
});
