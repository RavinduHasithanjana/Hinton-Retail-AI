import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { ensureTestDatabase, setupTestEnv, teardownTestDatabase } from '../helpers/setup.js';

setupTestEnv();

const dbAvailable = await ensureTestDatabase();
let app;
let pool;

beforeAll(async () => {
  if (!dbAvailable) return;
  const { createApp } = await import('../../src/app.js');
  app = createApp();
  pool = await import('../../src/database/pool.js');
});

afterAll(async () => {
  if (pool?.closePool) await pool.closePool();
  await teardownTestDatabase();
});

const api = '/api/v1';

async function ownerLogin() {
  const res = await request(app).post(`${api}/auth/login`).send({
    organizationSlug: 'wl-perera',
    email: 'owner@wlperera.lk',
    password: 'HintonOwner2026!',
  });
  if (res.status !== 200) throw new Error(`login failed: ${JSON.stringify(res.body)}`);
  return res.body.data;
}

function authed(token) {
  return { Authorization: `Bearer ${token}` };
}

describe.skipIf(!dbAvailable)('Phase 5 — Offline-First POS sync, conflict detection & reconciliation', () => {
  let token;
  let branchId;
  let cement;

  beforeAll(async () => {
    const owner = await ownerLogin();
    token = owner.accessToken;
    const branches = await request(app).get(`${api}/branches`).set(authed(token));
    branchId = branches.body.data.find((b) => b.code === 'PDR').id;
  });

  it('downloads a complete branch catalog & customer snapshot without leaking cost fields', async () => {
    const snap = await request(app)
      .get(`${api}/sync/snapshot`)
      .query({ branchId })
      .set(authed(token));
    expect(snap.status).toBe(200);
    expect(snap.body.data.branch.id).toBe(branchId);
    expect(snap.body.data.products.length).toBeGreaterThanOrEqual(50);
    cement = snap.body.data.products.find((p) => p.sku === 'CEM-50-LANWA');
    expect(cement).toBeTruthy();
    expect(cement.purchasePrice).toBeUndefined();
    expect(cement.landedCost).toBeUndefined();
  });

  it('syncs a valid offline cash sale idempotently (retry replays without double-posting)', async () => {
    const idem = `pos-test:${randomUUID()}`;
    const event = {
      idempotencyKey: idem,
      localReceiptNo: 'OFF-PDR-000001',
      branchId,
      occurredAt: new Date().toISOString(),
      items: [
        {
          productId: cement.id,
          qty: '2',
          discountPct: 0,
          expectedUnitPrice: cement.retailPrice,
        },
      ],
      invoiceDiscount: '0.00',
      deliveryCharge: '0.00',
      payments: [{ method: 'cash', amount: (Number(cement.retailPrice) * 2).toFixed(2) }],
      offlineTotal: (Number(cement.retailPrice) * 2).toFixed(2),
    };

    const push1 = await request(app).post(`${api}/sync/push`).set(authed(token)).send({
      deviceKey: 'pos-test-01',
      batchId: randomUUID(),
      events: [event],
    });
    expect(push1.status).toBe(200);
    expect(push1.body.data.summary.applied).toBe(1);
    const invNo = push1.body.data.results[0].invoiceNo;
    expect(invNo).toMatch(/^INV-\d{6}$/);

    // Re-pushing the exact same idempotency key replays safely without a duplicate sale.
    const push2 = await request(app).post(`${api}/sync/push`).set(authed(token)).send({
      deviceKey: 'pos-test-01',
      batchId: randomUUID(),
      events: [event],
    });
    expect(push2.status).toBe(200);
    expect(push2.body.data.summary.replayed).toBe(1);
    expect(push2.body.data.results[0].invoiceNo).toBe(invNo);
  });

  it('detects PRICE_DRIFT and INSUFFICIENT_STOCK conflicts and lets admin reconcile them', async () => {
    // 1. Price drift conflict (terminal billed at Rs 1399 instead of live 1450).
    const driftKey = `pos-test:${randomUUID()}`;
    const stockKey = `pos-test:${randomUUID()}`;
    const discardKey = `pos-test:${randomUUID()}`;

    const push = await request(app).post(`${api}/sync/push`).set(authed(token)).send({
      deviceKey: 'pos-test-01',
      batchId: randomUUID(),
      events: [
        {
          idempotencyKey: driftKey,
          localReceiptNo: 'OFF-PDR-000002',
          branchId,
          occurredAt: new Date().toISOString(),
          items: [{ productId: cement.id, qty: '1', discountPct: 0, expectedUnitPrice: '1399.00' }],
          payments: [{ method: 'cash', amount: '1399.00' }],
          offlineTotal: '1399.00',
        },
        {
          idempotencyKey: stockKey,
          localReceiptNo: 'OFF-PDR-000003',
          branchId,
          occurredAt: new Date().toISOString(),
          items: [{ productId: cement.id, qty: '99999', discountPct: 0, expectedUnitPrice: cement.retailPrice }],
          payments: [{ method: 'cash', amount: (Number(cement.retailPrice) * 99999).toFixed(2) }],
          offlineTotal: (Number(cement.retailPrice) * 99999).toFixed(2),
        },
        {
          idempotencyKey: discardKey,
          localReceiptNo: 'OFF-PDR-000004',
          branchId,
          occurredAt: new Date().toISOString(),
          items: [{ productId: cement.id, qty: '1', discountPct: 0, expectedUnitPrice: '1300.00' }],
          payments: [{ method: 'cash', amount: '1300.00' }],
          offlineTotal: '1300.00',
        },
      ],
    });
    expect(push.status).toBe(200);
    expect(push.body.data.summary.conflicts).toBe(3);

    const driftRes = push.body.data.results.find((r) => r.idempotencyKey === driftKey);
    const stockRes = push.body.data.results.find((r) => r.idempotencyKey === stockKey);
    const discardRes = push.body.data.results.find((r) => r.idempotencyKey === discardKey);
    expect(driftRes.conflictCode).toBe('PRICE_DRIFT');
    expect(stockRes.conflictCode).toBe('INSUFFICIENT_STOCK');

    // Admin resolves price drift using live server price.
    const r1 = await request(app)
      .post(`${api}/sync/events/${driftRes.syncEventId}/resolve`)
      .set(authed(token))
      .send({ action: 'apply_current_price', note: 'Approved live price delta' });
    expect(r1.status).toBe(200);
    expect(r1.body.data.status).toBe('resolved');
    expect(r1.body.data.appliedInvoiceNo).toMatch(/^INV-\d{6}$/);

    // Admin discards duplicate test receipt.
    const r2 = await request(app)
      .post(`${api}/sync/events/${discardRes.syncEventId}/resolve`)
      .set(authed(token))
      .send({ action: 'discard', note: 'Already entered manually' });
    expect(r2.status).toBe(200);
    expect(r2.body.data.status).toBe('discarded');

    // Admin resolves oversold stock conflict with stock cover adjustment.
    const r3 = await request(app)
      .post(`${api}/sync/events/${stockRes.syncEventId}/resolve`)
      .set(authed(token))
      .send({ action: 'apply_allow_negative_stock', note: 'Counted extra pallet in yard' });
    expect(r3.status).toBe(200);
    expect(r3.body.data.status).toBe('resolved');
    expect(r3.body.data.appliedInvoiceNo).toMatch(/^INV-\d{6}$/);
  });
});
