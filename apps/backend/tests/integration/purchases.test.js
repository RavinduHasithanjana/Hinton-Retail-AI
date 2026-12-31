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

describe.skipIf(!dbAvailable)('purchasing: PO → GRN → bill → payment (spec §9)', () => {
  let token;
  let branchId;
  let cement;   // avg cost starts at 1310.0000 (seed), stock 220
  let brick;    // avg cost 14.5000, stock 9000
  let supplier; // Lanwa — 30-day credit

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

    const suppliers = await request(app).get(`${api}/suppliers`).set(authed(token));
    supplier = suppliers.body.data.find((s) => s.creditDays === 30); // Lanwa
  });

  const avgCostOf = async (productId) => {
    const res = await request(app)
      .get(`${api}/inventory/balances`)
      .query({ search: '', pageSize: '200' })
      .set(authed(token));
    const row = res.body.data.find((b) => b.productId === productId);
    return { qty: Number(row.qtyOnHand), avg: Number(row.avgCost) };
  };

  it('creates a supplier purchase order in pending_approval state', async () => {
    const po = await request(app).post(`${api}/purchases/orders`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      items: [
        { productId: cement.id, qty: '200', unitCost: '1290.0000' },
      ],
      taxTotal: '0',
      notes: 'Monthly cement stock',
    });
    expect(po.status).toBe(201);
    expect(po.body.data.poNo).toMatch(/^PO-\d{6}$/);
    expect(po.body.data.status).toBe('pending_approval');
    expect(po.body.data.total).toBe('258000.00');
    expect(po.body.data.supplierName).toBe(supplier.name);
  });

  it('cannot receive goods against an unapproved order', async () => {
    const pos = await request(app).get(`${api}/purchases/orders`).set(authed(token));
    const po = pos.body.data[0];
    const grn = await request(app).post(`${api}/purchases/grns`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      poId: po.id,
      items: [{ productId: cement.id, qty: '100', unitCost: '1290.0000' }],
    });
    expect(grn.status).toBe(422);
    expect(grn.body.error.code).toBe('PO_NOT_RECEIVABLE');
  });

  it('approves the order, receives a partial GRN with landed costs, updates stock + weighted average cost', async () => {
    const pos = await request(app).get(`${api}/purchases/orders`).set(authed(token));
    const po = pos.body.data[0];

    const approved = await request(app)
      .post(`${api}/purchases/orders/${po.id}/approve`)
      .set(authed(token));
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe('approved');

    const before = await avgCostOf(cement.id);

    // Receive 100 bags @ 1290 + Rs. 5,000 transport allocated by value.
    const grn = await request(app).post(`${api}/purchases/grns`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      poId: po.id,
      items: [{ productId: cement.id, qty: '100', unitCost: '1290.0000' }],
      landedCostTotal: '5000.00',
      landedCostMethod: 'by_value',
      notes: 'Lorry 100 bags',
    });
    expect(grn.status).toBe(201);
    expect(grn.body.data.grnNo).toMatch(/^GRN-\d{6}$/);

    // effective cost = (1290×100 + 5000)/100 = 1340
    const item = grn.body.data.items[0];
    expect(Number(item.effectiveCost)).toBeCloseTo(1340, 3);

    const after = await avgCostOf(cement.id);
    expect(after.qty).toBe(before.qty + 100);
    // Weighted average: (220×1310 + 100×1340) / 320
    const expectedAvg = (before.qty * before.avg + 100 * 1340) / (before.qty + 100);
    expect(after.avg).toBeCloseTo(expectedAvg, 3);

    // PO moved to partially_received with received_qty tracked.
    const refreshedPo = await request(app)
      .get(`${api}/purchases/orders/${po.id}`)
      .set(authed(token));
    expect(refreshedPo.body.data.status).toBe('partially_received');
    expect(Number(refreshedPo.body.data.items[0].receivedQty)).toBe(100);

    // The immutable ledger has the 'grn' movement.
    const movements = await request(app)
      .get(`${api}/inventory/movements`)
      .query({ productId: cement.id, pageSize: '10' })
      .set(authed(token));
    const grnMove = movements.body.data.find((m) => m.movementType === 'grn' && Number(m.qtyDelta) === 100);
    expect(grnMove).toBeTruthy();
  });

  it('rejects receiving more than the ordered quantity', async () => {
    const pos = await request(app)
      .get(`${api}/purchases/orders`)
      .query({ status: 'partially_received' })
      .set(authed(token));
    const po = pos.body.data[0];
    const grn = await request(app).post(`${api}/purchases/grns`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      poId: po.id,
      items: [{ productId: cement.id, qty: '150', unitCost: '1290.0000' }], // only 100 left
    });
    expect(grn.status).toBe(422);
    expect(grn.body.error.code).toBe('PO_QTY_EXCEEDED');
  });

  it('adds the supplier bill with the 30-day credit period (due date), blocks duplicate bill numbers', async () => {
    const grns = await request(app).get(`${api}/purchases/grns`).set(authed(token));
    const grn = grns.body.data[0];

    const inv = await request(app).post(`${api}/purchases/invoices`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      grnId: grn.id,
      supplierInvoiceNo: 'LANWA-BILL-1001',
    });
    expect(inv.status).toBe(201);
    expect(inv.body.data.invoiceNo).toMatch(/^PINV-\d{6}$/);
    expect(inv.body.data.status).toBe('unpaid');
    // Credit period from the supplier's terms: 30 days.
    expect(inv.body.data.creditDays).toBe(30);
    const dueDate = new Date(inv.body.data.dueDate);
    const invoiceDate = new Date(inv.body.data.invoiceDate);
    expect((dueDate - invoiceDate) / 86400000).toBe(30);
    // Total = GRN value incl. landed cost: 100×1290 + 5000 = 134000
    expect(inv.body.data.total).toBe('134000.00');
    expect(inv.body.data.dueAmount).toBe('134000.00');

    // Duplicate supplier bill number → 409.
    const dup = await request(app).post(`${api}/purchases/invoices`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      grnId: grn.id,
      supplierInvoiceNo: 'LANWA-BILL-1001',
    });
    expect(dup.status).toBe(409);

    // Explicit creditDays override the supplier default (30 → 45).
    const inv2 = await request(app).post(`${api}/purchases/invoices`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      supplierInvoiceNo: 'LANWA-BILL-1002',
      creditDays: 45,
      items: [{ productId: brick.id, qty: '1000', unitCost: '14.0000' }],
    });
    expect(inv2.status).toBe(201);
    expect(inv2.body.data.creditDays).toBe(45);
    expect(inv2.body.data.total).toBe('14000.00');
  });

  it('shows the supplier outstanding balance and overdue computation', async () => {
    const suppliers = await request(app).get(`${api}/suppliers`).set(authed(token));
    const row = suppliers.body.data.find((s) => s.creditDays === 30);
    // 134000 (GRN bill) + 14000 (standalone brick bill) — nothing paid yet.
    expect(Number(row.outstanding)).toBe(148000);
    expect(row.openInvoices).toBe(2);
  });

  it('records a partial supplier payment (FIFO auto-allocation) then settles the rest', async () => {
    const invoices = await request(app)
      .get(`${api}/purchases/invoices`)
      .set(authed(token));
    const bill134k = invoices.body.data.find((i) => i.total === '134000.00');
    const bill14k = invoices.body.data.find((i) => i.total === '14000.00');

    // Partial payment — no explicit allocation: FIFO takes the oldest due bill.
    const pay1 = await request(app).post(`${api}/purchases/payments`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      method: 'bank_transfer',
      amount: '50000.00',
    });
    expect(pay1.status).toBe(201);
    expect(pay1.body.data.allocations.length).toBe(1);
    expect(pay1.body.data.allocations[0].invoiceNo).toBe(bill134k.invoiceNo);
    expect(pay1.body.data.allocations[0].amount).toBe('50000.00');

    // Invoice now partial.
    const partial = await request(app)
      .get(`${api}/purchases/invoices/${bill134k.id}`)
      .set(authed(token));
    expect(partial.body.data.status).toBe('partial');
    expect(partial.body.data.paidAmount).toBe('50000.00');
    expect(partial.body.data.dueAmount).toBe('84000.00');

    // Explicit allocation that exceeds the due amount is rejected.
    const over = await request(app).post(`${api}/purchases/payments`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      method: 'cash',
      amount: '99999.00',
      allocations: [{ invoiceId: bill134k.id, amount: '99999.00' }],
    });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('OVER_ALLOCATION');

    // Allocations must sum exactly to the payment.
    const mismatch = await request(app).post(`${api}/purchases/payments`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      method: 'cash',
      amount: '20000.00',
      allocations: [{ invoiceId: bill14k.id, amount: '14000.00' }],
    });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error.code).toBe('ALLOCATION_MISMATCH');

    // Settle both remaining bills in one payment with explicit allocations.
    const pay2 = await request(app).post(`${api}/purchases/payments`).set(authed(token)).send({
      branchId,
      supplierId: supplier.id,
      method: 'cheque',
      amount: '98000.00',
      reference: 'CHEQUE-778899',
      allocations: [
        { invoiceId: bill134k.id, amount: '84000.00' },
        { invoiceId: bill14k.id, amount: '14000.00' },
      ],
    });
    expect(pay2.status).toBe(201);

    const paid1 = await request(app)
      .get(`${api}/purchases/invoices/${bill134k.id}`)
      .set(authed(token));
    const paid2 = await request(app)
      .get(`${api}/purchases/invoices/${bill14k.id}`)
      .set(authed(token));
    expect(paid1.body.data.status).toBe('paid');
    expect(paid2.body.data.status).toBe('paid');

    // Supplier outstanding back to zero.
    const suppliers = await request(app).get(`${api}/suppliers`).set(authed(token));
    const row = suppliers.body.data.find((s) => s.creditDays === 30);
    expect(Number(row.outstanding)).toBe(0);
  });

  it('keeps purchasing data tenant-isolated', async () => {
    // A second org (registered fresh) sees no suppliers or bills.
    const slug = `iso-${randomBytes(4).toString('hex')}`;
    const reg = await request(app).post(`${api}/auth/register`).send({
      organizationName: `Iso Org ${slug}`,
      slug,
      fullName: 'Iso Owner',
      email: `owner@${slug}.test`,
      password: 'IsoPass123456!',
    });
    const isoToken = reg.body.data.accessToken;

    const suppliers = await request(app).get(`${api}/suppliers`).set(authed(isoToken));
    expect(suppliers.body.data.length).toBe(0);

    const invoices = await request(app).get(`${api}/purchases/invoices`).set(authed(isoToken));
    expect(invoices.body.data.length).toBe(0);

    // And cannot address another tenant's supplier by id.
    const cross = await request(app)
      .get(`${api}/suppliers/${supplier.id}`)
      .set(authed(isoToken));
    expect(cross.status).toBe(404);
  });
  it('receives a mobile reference once and protects counts against intervening sales or receipts', async () => {
    const warehouses = await request(app).get(`${api}/inventory/warehouses`).set(authed(token)).expect(200);
    const warehouseId = warehouses.body.data.find(w => w.branchId === branchId).id;
    const payload = { branchId, supplierId: supplier.id, supplierReference: 'INV-TEST-403',
      items: [{productId: brick.id, qty: '3', unitCost: '12'}] };
    const receive = () => request(app).post(`${api}/purchases/grns`).set(authed(token)).send(payload);
    const before = await avgCostOf(brick.id);
    const results = await Promise.all([receive(), receive()]);
    expect(results.map(r => r.status).sort()).toEqual([201,409]);
    const history = await request(app).get(`${api}/purchases/grns`).query({ branchId, search: 'INV-TEST-403' }).set(authed(token)).expect(200);
    expect(history.body.data).toHaveLength(1);
    await request(app).post(`${api}/inventory/adjustments`).set(authed(token)).send({
      warehouseId,productId:brick.id,expectedQty:String(before.qty),newQty:'20',reason:'Late count',
    }).expect(409);
    expect((await avgCostOf(brick.id)).qty).toBe(before.qty+3);
  });

  it('creates a missing balance on count and values new goods after negative stock', async () => {
    const { rows: [org] } = await pool.systemQuery("SELECT id FROM organizations WHERE slug='wl-perera'");
    const ctx = { organizationId: org.id };
    const { rows: [product] } = await pool.query(ctx,
      `INSERT INTO products (organization_id, unit_id, sku, name)
       SELECT organization_id, id, 'MOBILE-TEST', 'New item' FROM units
       WHERE organization_id=$1 AND abbreviation='pc' RETURNING id`, [org.id]);
    const warehouses = await request(app).get(`${api}/inventory/warehouses`).set(authed(token)).expect(200);
    const warehouseId = warehouses.body.data.find(w => w.branchId === branchId).id;
    const filter = { productId: product.id, warehouseId };
    await request(app).post(`${api}/inventory/adjustments`).set(authed(token)).send({
      ...filter, expectedQty: '0', newQty: '7', reason: 'First count',
    }).expect(200);
    const stock = async () => (await request(app).get(`${api}/inventory/balances`)
      .query(filter).set(authed(token)).expect(200)).body.data;
    expect(await stock()).toMatchObject([{qtyOnHand:'7.0000'}]);
    await pool.query(ctx,
      'UPDATE inventory_balances SET qty_on_hand=-5 WHERE organization_id=$1 AND product_id=$2',
      [org.id, product.id]);
    await request(app).post(`${api}/purchases/grns`).set(authed(token)).send({
      branchId, supplierId: supplier.id, supplierReference: 'REC-TEST',
      items: [{ productId: product.id, qty: '20', unitCost: '120' }],
    }).expect(201);
    expect(await stock()).toMatchObject([{qtyOnHand:'15.0000',avgCost:'120.0000'}]);
  });

});
