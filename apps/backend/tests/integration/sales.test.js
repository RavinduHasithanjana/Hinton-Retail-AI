import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { ensureTestDatabase, setupTestEnv, teardownTestDatabase } from '../helpers/setup.js';

setupTestEnv();

const dbAvailable = await ensureTestDatabase();
let app;
let pool;

beforeAll(async () => {
  if (!dbAvailable) return;
  const { createApp } = await import('../../src/app.js');
  app = createApp();
  const poolModule = await import('../../src/database/pool.js');
  pool = poolModule;
});

afterAll(async () => {
  if (pool?.getPool) await pool.closePool();
  await teardownTestDatabase();
});

const api = '/api/v1';

/**
 * Sales tests run against the SEEDED wl-perera organization — the catalog
 * (products/customers/stock) is per-tenant, so fresh orgs have nothing to
 * sell. Stock assertions are DELTA-based so test order never matters.
 */
async function ownerLogin() {
  const res = await request(app).post(`${api}/auth/login`).send({
    organizationSlug: 'wl-perera',
    email: 'owner@wlperera.lk',
    password: 'HintonOwner2026!',
  });
  if (res.status !== 200) throw new Error(`owner login failed: ${JSON.stringify(res.body)}`);
  return res.body.data;
}

async function cashierLogin() {
  const res = await request(app).post(`${api}/auth/login`).send({
    organizationSlug: 'wl-perera',
    email: 'cashier.pdr@wlperera.lk',
    password: 'HintonCashier2026!',
  });
  return res.body.data;
}

function authed(token) {
  return { Authorization: `Bearer ${token}` };
}

const idemKey = () => randomBytes(8).toString('hex');

describe.skipIf(!dbAvailable)('POS billing (spec §7 acceptance criteria)', () => {
  let token;
  let branchId;
  let cement; // retail 1450, contractor 1420, minSell 1350
  let brick;  // retail 18, wholesale 16.5, contractor 17, minSell 15.5
  let customers;
  let cashier;

  beforeAll(async () => {
    const owner = await ownerLogin();
    token = owner.accessToken;

    const branches = await request(app).get(`${api}/branches`).set(authed(token));
    branchId = branches.body.data.find((b) => b.code === 'PDR').id;

    const cem = await request(app)
      .get(`${api}/products/lookup`)
      .query({ code: 'CEM-50-LANWA', branchId })
      .set(authed(token));
    cement = cem.body.data;

    const brk = await request(app)
      .get(`${api}/products/lookup`)
      .query({ code: 'BRICK-RED', branchId })
      .set(authed(token));
    brick = brk.body.data;

    const custs = await request(app).get(`${api}/customers`).set(authed(token));
    customers = custs.body.data;

    // Manager PIN for approval tests.
    const users = await request(app)
      .get(`${api}/users`)
      .query({ search: 'Nimal' })
      .set(authed(token));
    const manager = users.body.data.find((u) => u.email === 'manager.pdr@wlperera.lk');
    await request(app)
      .patch(`${api}/users/${manager.id}/pin`)
      .set(authed(token))
      .send({ pin: '5566' });

    cashier = await cashierLogin();
  });

  const cementStock = async () => {
    const res = await request(app)
      .get(`${api}/products/lookup`)
      .query({ code: 'CEM-50-LANWA', branchId })
      .set(authed(token));
    return Number(res.body.data.qtyOnHand);
  };

  it('creates an atomic sale: invoice + items + payments + stock movement', async () => {
    const before = await cementStock();
    const sale = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': idemKey() }).send({
      branchId,
      items: [{ productId: cement.id, qty: '5' }],
      invoiceDiscount: '0',
      deliveryCharge: '0',
      payments: [{ method: 'cash', amount: '7250.00' }],
    });
    expect(sale.status).toBe(201);
    expect(sale.body.data.total).toBe('7250.00');
    expect(sale.body.data.invoiceNo).toMatch(/^INV-\d{6}$/);
    expect(await cementStock()).toBe(before - 5);

    const movements = await request(app)
      .get(`${api}/inventory/movements`)
      .query({ productId: cement.id, pageSize: '10' })
      .set(authed(token));
    const saleMove = movements.body.data.find((m) => m.movementType === 'sale');
    expect(saleMove).toBeTruthy();
    expect(Number(saleMove.qtyDelta)).toBe(-5);
  });

  it('is idempotent: same key replays the same invoice; different body is rejected', async () => {
    const before = await cementStock();
    const key = idemKey();
    const body = {
      branchId,
      items: [{ productId: cement.id, qty: '3' }],
      invoiceDiscount: '0',
      deliveryCharge: '0',
      payments: [{ method: 'cash', amount: '4350.00' }],
    };
    const first = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': key }).send(body);
    expect(first.status).toBe(201);

    const retry = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': key }).send(body);
    expect(retry.status).toBe(200);
    expect(retry.body.data.invoiceNo).toBe(first.body.data.invoiceNo);
    expect(retry.body.meta.replayed).toBe(true);

    const tampered = await request(app)
      .post(`${api}/sales`)
      .set({ ...authed(token), 'Idempotency-Key': key })
      .send({ ...body, items: [{ productId: cement.id, qty: '1' }] });
    expect(tampered.status).toBe(409);
    expect(tampered.body.error.code).toBe('IDEMPOTENCY_REPLAY');

    expect(await cementStock()).toBe(before - 3); // exactly once
  });

  it('rejects stock overdraft and rolls back completely', async () => {
    const before = await cementStock();
    const sale = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': idemKey() }).send({
      branchId,
      items: [{ productId: cement.id, qty: '99999' }],
      invoiceDiscount: '0',
      deliveryCharge: '0',
      payments: [{ method: 'cash', amount: '144998550.00' }],
    });
    expect(sale.status).toBe(422);
    expect(sale.body.error.code).toBe('INSUFFICIENT_STOCK');
    expect(await cementStock()).toBe(before);
  });

  it('allows first and subsequent negative sales only while enabled', async () => {
    const { rows: [org] } = await pool.systemQuery("SELECT id FROM organizations WHERE slug='wl-perera'");
    const { rows: [product] } = await pool.query({ organizationId: org.id },
      `INSERT INTO products (organization_id, unit_id, sku, name, retail_price)
       SELECT organization_id, id, 'FIRST-SALE', 'First sale', 10 FROM units
       WHERE organization_id=$1 AND abbreviation='pc' RETURNING id`, [org.id]);
    const toggle = (value) => request(app).put(`${api}/organizations/me/settings`)
      .set(authed(token)).send({ key: 'sales.allow_negative_stock', value }).expect(200);
    const sell = () => request(app).post(`${api}/sales`)
      .set({ ...authed(cashier.accessToken), 'Idempotency-Key': idemKey() })
      .send({ branchId, items: [{ productId: product.id, qty: '2' }],
        invoiceDiscount: '0', deliveryCharge: '0', payments: [{ method: 'cash', amount: '20.00' }] });
    await toggle(true);
    try {
      await sell().expect(201);
      await sell().expect(201);
    } finally {
      await toggle(false);
    }
    const blocked = await sell().expect(422);
    expect(blocked.body.error.code).toBe('INSUFFICIENT_STOCK');
    const lookup = await request(app).get(`${api}/products/lookup`)
      .query({ code: 'FIRST-SALE', branchId }).set(authed(token));
    expect(Number(lookup.body.data.qtyOnHand)).toBe(-4);
  });

  it('enforces the margin floor via manager PIN for cashiers', async () => {
    const body = {
      branchId,
      items: [{ productId: brick.id, qty: '100', discountPct: 30 }], // 12.6 < 15.5 floor
      invoiceDiscount: '0',
      deliveryCharge: '0',
      payments: [{ method: 'cash', amount: '1260.00' }],
    };
    const blocked = await request(app)
      .post(`${api}/sales`)
      .set({ ...authed(cashier.accessToken), 'Idempotency-Key': idemKey() })
      .send(body);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe('DISCOUNT_BELOW_FLOOR');

    const wrongPin = await request(app)
      .post(`${api}/sales`)
      .set({ ...authed(cashier.accessToken), 'Idempotency-Key': idemKey() })
      .send({ ...body, managerPin: '0000' });
    expect(wrongPin.status).toBe(422);
    expect(wrongPin.body.error.code).toBe('MANAGER_APPROVAL_INVALID');

    const approved = await request(app)
      .post(`${api}/sales`)
      .set({ ...authed(cashier.accessToken), 'Idempotency-Key': idemKey() })
      .send({ ...body, managerPin: '5566' });
    expect(approved.status).toBe(201);
    expect(approved.body.data.total).toBe('1260.00');
  });

  it('enforces customer credit limits; credit accumulates outstanding', async () => {
    const kasun = customers.find((c) => c.name.includes('Kasun')); // wholesale 16.5, limit 30000
    expect(kasun).toBeTruthy();

    // Two credit sales that individually pass but accumulate past the limit:
    // 1000 × 16.5 = 16500 each; 16500 + 16500 = 33000 > 30000.
    const first = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': idemKey() }).send({
      branchId,
      customerId: kasun.id,
      items: [{ productId: brick.id, qty: '1000' }],
      invoiceDiscount: '0',
      deliveryCharge: '0',
      payments: [{ method: 'credit', amount: '16500.00' }],
    });
    expect(first.status).toBe(201);
    expect(first.body.data.dueAmount).toBe('16500.00'); // receivable, not "paid"

    const second = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': idemKey() }).send({
      branchId,
      customerId: kasun.id,
      items: [{ productId: brick.id, qty: '1000' }],
      invoiceDiscount: '0',
      deliveryCharge: '0',
      payments: [{ method: 'credit', amount: '16500.00' }],
    });
    expect(second.status).toBe(422);
    expect(second.body.error.code).toBe('CREDIT_LIMIT_EXCEEDED');
  });

  it('filters customer bills by original credit and current balance, including split payments', async () => {
    const customerId = customers.find((c) => c.name.includes('Kasun')).id;
    const issue = async (payments) => {
      const res = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': idemKey() })
        .send({ branchId, customerId, items: [{ productId: brick.id, qty: '2' }], payments }).expect(201);
      return res.body.data;
    };
    const cash = await issue([{ method: 'cash', amount: '33.00' }]);
    const split = await issue([{ method: 'cash', amount: '13.00' }, { method: 'credit', amount: '20.00' }]);
    const list = async (billType, extra = {}) => {
      const res = await request(app).get(`${api}/sales`).set(authed(token))
        .query({ customerId, billType, ...extra }).expect(200);
      return res.body.data;
    };
    const all = await list('all');
    expect(all.every((row) => row.customerId === customerId)).toBe(true);
    expect(all.map((row) => row.id)).toContain(cash.id);
    expect((await list('all', { page: 2, pageSize: 1 }))[0].id).toBe(all[1].id);
    expect((await list('credit')).map((row) => row.id)).not.toContain(cash.id);
    expect((await list('unpaid')).map((row) => row.id)).toContain(split.id);
    const other = customers.find((c) => c.id !== customerId);
    expect(await list('credit', { customerId: other.id, search: split.invoiceNo })).toEqual([]);
    const detail = await request(app).get(`${api}/sales/${split.id}`).set(authed(token)).expect(200);
    expect(detail.body.data.items[0].productId).toBe(brick.id);
    const amount = (await list('unpaid')).reduce((sum, r) => sum + Number(r.dueAmount), 0).toFixed(2);
    await request(app).post(`${api}/customer-payments`).set(authed(token))
      .send({ branchId, customerId, method: 'cash', amount }).expect(201);
    expect(await list('unpaid')).toEqual([]);
    expect(await list('credit', { search: split.invoiceNo })).toMatchObject([
      { id: split.id, isCredit: true, dueAmount: '0.00' },
    ]);
  });

  it('rejects payment totals that do not match the bill', async () => {
    const sale = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': idemKey() }).send({
      branchId,
      items: [{ productId: cement.id, qty: '2' }],
      invoiceDiscount: '0',
      deliveryCharge: '0',
      payments: [{ method: 'cash', amount: '999.00' }],
    });
    expect(sale.status).toBe(422);
    expect(sale.body.error.code).toBe('PAYMENT_MISMATCH');
  });

  it('applies customer price tiers (contractor pricing)', async () => {
    const contractor = customers.find((c) => c.customerType === 'contractor');
    const sale = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': idemKey() }).send({
      branchId,
      customerId: contractor.id,
      items: [{ productId: brick.id, qty: '100' }], // contractor 17.00
      invoiceDiscount: '0',
      deliveryCharge: '0',
      payments: [{ method: 'cash', amount: '1700.00' }],
    });
    expect(sale.status).toBe(201);
    expect(sale.body.data.priceKind).toBe('contractor');
    expect(sale.body.data.total).toBe('1700.00');
  });

  it('voids an invoice: restores stock and refunds payments', async () => {
    const before = await cementStock();
    const sale = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': idemKey() }).send({
      branchId,
      items: [{ productId: cement.id, qty: '10' }],
      invoiceDiscount: '0',
      deliveryCharge: '0',
      payments: [{ method: 'cash', amount: '14500.00' }],
    });
    expect(sale.status).toBe(201);

    const voided = await request(app)
      .post(`${api}/sales/${sale.body.data.id}/void`)
      .set(authed(token))
      .send({ reason: 'Test void — wrong items' });
    expect(voided.status).toBe(200);
    expect(await cementStock()).toBe(before);

    const detail = await request(app).get(`${api}/sales/${sale.body.data.id}`).set(authed(token));
    expect(detail.body.data.status).toBe('voided');
    const refunds = detail.body.data.payments.filter((p) => p.direction === 'out');
    expect(refunds.length).toBe(1);
    expect(refunds[0].amount).toBe('14500.00');
  });

  it('processes partial returns with restock, refund, and over-return protection', async () => {
    const before = await cementStock();
    const sale = await request(app).post(`${api}/sales`).set({ ...authed(token), 'Idempotency-Key': idemKey() }).send({
      branchId,
      items: [{ productId: cement.id, qty: '10' }],
      invoiceDiscount: '0',
      deliveryCharge: '0',
      payments: [{ method: 'cash', amount: '14500.00' }],
    });
    expect(sale.status).toBe(201);

    const ret = await request(app)
      .post(`${api}/sales/${sale.body.data.id}/returns`)
      .set(authed(token))
      .send({
        items: [{ productId: cement.id, qty: '3' }],
        reason: 'Damaged bags',
        restock: true,
        refundMethod: 'cash',
      });
    expect(ret.status).toBe(201);
    expect(ret.body.data.returnNo).toMatch(/^RET-\d{6}$/);
    expect(ret.body.data.refundTotal).toBe('4350.00');
    expect(await cementStock()).toBe(before - 10 + 3);

    const overRet = await request(app)
      .post(`${api}/sales/${sale.body.data.id}/returns`)
      .set(authed(token))
      .send({
        items: [{ productId: cement.id, qty: '8' }], // only 7 returnable
        reason: 'Too many',
        restock: true,
        refundMethod: 'cash',
      });
    expect(overRet.status).toBe(422);
    expect(overRet.body.error.code).toBe('RETURN_QTY_EXCEEDED');
  });

  it('hides cost fields from cashiers (products.cost.view gate)', async () => {
    const list = await request(app)
      .get(`${api}/products`)
      .query({ search: 'cement' })
      .set(authed(cashier.accessToken));
    expect(list.status).toBe(200);
    const row = list.body.data[0];
    expect(row).toBeTruthy();
    expect(row.purchasePrice).toBeUndefined();
    expect(row.landedCost).toBeUndefined();

    const ownerList = await request(app)
      .get(`${api}/products`)
      .query({ search: 'cement' })
      .set(authed(token));
    expect(ownerList.body.data[0].landedCost).toBeTruthy();
  });
});
