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

describe.skipIf(!dbAvailable)('Phase 2 completion: transfers, counts, CSV, unit conversions, held bills & shifts', () => {
  let token;
  let branchId;
  let warehouses;
  let cement;

  beforeAll(async () => {
    const owner = await ownerLogin();
    token = owner.accessToken;

    const branches = await request(app).get(`${api}/branches`).set(authed(token));
    branchId = branches.body.data.find((b) => b.code === 'PDR').id;

    const whs = await request(app).get(`${api}/inventory/warehouses`).set(authed(token));
    warehouses = whs.body.data;

    const cem = await request(app)
      .get(`${api}/products/lookup`)
      .query({ code: 'CEM-50-LANWA', branchId })
      .set(authed(token));
    cement = cem.body.data;
  });

  it('creates, lists and deletes unit conversions', async () => {
    const ref = await request(app).get(`${api}/products/reference`).set(authed(token));
    const units = ref.body.data.units;
    expect(units.length).toBeGreaterThanOrEqual(2);

    const created = await request(app)
      .post(`${api}/products/unit-conversions`)
      .set(authed(token))
      .send({ fromUnitId: units[0].id, toUnitId: units[1].id, factor: '50' });
    expect(created.status).toBe(201);

    const list = await request(app).get(`${api}/products/unit-conversions`).set(authed(token));
    expect(list.body.data.some((c) => c.id === created.body.data.id)).toBe(true);

    const del = await request(app)
      .delete(`${api}/products/unit-conversions/${created.body.data.id}`)
      .set(authed(token));
    expect(del.status).toBe(200);
  });

  it('exports catalog to CSV and bulk-imports/upserts products via CSV', async () => {
    const exp = await request(app).get(`${api}/products/export`).set(authed(token));
    expect(exp.status).toBe(200);
    expect(exp.text).toContain('CEM-50-LANWA');

    const csv = [
      'sku,name,category,brand,unit,retail_price,wholesale_price,contractor_price,min_sell_price,purchase_price,landed_cost',
      'CSV-TEST-001,Test Brass Valve 1/2,Plumbing,Generic,pc,850.00,800.00,780.00,720.00,600.00,620.00',
    ].join('\n');

    const imp1 = await request(app).post(`${api}/products/import`).set(authed(token)).send({ csv });
    expect(imp1.status).toBe(200);
    expect(imp1.body.data.created).toBe(1);

    const imp2 = await request(app).post(`${api}/products/import`).set(authed(token)).send({ csv });
    expect(imp2.status).toBe(200);
    expect(imp2.body.data.updated).toBe(1);
  });

  it('transfers stock between warehouses (draft → dispatch → receive) with ledger movements', async () => {
    const fromWh = warehouses.find((w) => w.code.startsWith('PDR')) ?? warehouses[0];
    const toWh = warehouses.find((w) => w.id !== fromWh.id);

    const tr = await request(app)
      .post(`${api}/inventory/transfers`)
      .set(authed(token))
      .send({
        fromWarehouseId: fromWh.id,
        toWarehouseId: toWh.id,
        items: [{ productId: cement.id, qty: '15' }],
        notes: 'Branch restock',
      });
    expect(tr.status).toBe(201);
    expect(tr.body.data.transferNo).toMatch(/^TRF-\d{6}$/);

    const dispatched = await request(app)
      .post(`${api}/inventory/transfers/${tr.body.data.id}/dispatch`)
      .set(authed(token));
    expect(dispatched.status).toBe(200);
    expect(dispatched.body.data.status).toBe('in_transit');

    const received = await request(app)
      .post(`${api}/inventory/transfers/${tr.body.data.id}/receive`)
      .set(authed(token));
    expect(received.status).toBe(200);
    expect(received.body.data.status).toBe('received');
  });

  it('runs a physical stock count and reconciles variance into stock movements', async () => {
    const wh = warehouses.find((w) => w.code.startsWith('PDR')) ?? warehouses[0];
    const started = await request(app)
      .post(`${api}/inventory/counts`)
      .set(authed(token))
      .send({ warehouseId: wh.id, notes: 'Cycle count' });
    expect(started.status).toBe(201);
    const cemLine = started.body.data.items.find((i) => i.productId === cement.id);
    const newQty = String(Math.max(0, Number(cemLine.systemQty) - 2));

    const updated = await request(app)
      .patch(`${api}/inventory/counts/${started.body.data.id}/items`)
      .set(authed(token))
      .send({ items: [{ productId: cement.id, countedQty: newQty }] });
    expect(updated.status).toBe(200);

    const completed = await request(app)
      .post(`${api}/inventory/counts/${started.body.data.id}/complete`)
      .set(authed(token));
    expect(completed.status).toBe(200);
    expect(completed.body.data.status).toBe('completed');
    expect(completed.body.data.summary.adjustedCount).toBe(1);
  });

  it('holds/resumes POS bills, reconciles cashier shifts, and returns global search results', async () => {
    const held = await request(app)
      .post(`${api}/pos-ops/held`)
      .set(authed(token))
      .send({
        branchId,
        label: 'Contractor #1 waiting',
        items: [
          {
            productId: cement.id,
            sku: cement.sku,
            name: cement.name,
            unitAbbr: cement.unitAbbr,
            retailPrice: cement.retailPrice,
            wholesalePrice: cement.wholesalePrice,
            contractorPrice: cement.contractorPrice,
            minSellPrice: cement.minSellPrice,
            taxRate: '0',
            qty: '5',
            discountPct: 0,
          },
        ],
      });
    expect(held.status).toBe(201);

    const listHeld = await request(app).get(`${api}/pos-ops/held`).query({ branchId }).set(authed(token));
    expect(listHeld.body.data.some((h) => h.id === held.body.data.id)).toBe(true);

    await request(app).delete(`${api}/pos-ops/held/${held.body.data.id}`).set(authed(token));

    // Open shift with Rs 5,000 float, make a cash sale, close shift and verify variance.
    const opened = await request(app)
      .post(`${api}/pos-ops/shifts/open`)
      .set(authed(token))
      .send({ branchId, openingFloat: '5000.00' });
    expect(opened.status).toBe(201);

    const dupOpen = await request(app)
      .post(`${api}/pos-ops/shifts/open`)
      .set(authed(token))
      .send({ branchId, openingFloat: '1000.00' });
    expect(dupOpen.status).toBe(409);

    await request(app)
      .post(`${api}/sales`)
      .set(authed(token))
      .set('Idempotency-Key', randomUUID())
      .send({
        branchId,
        items: [{ productId: cement.id, qty: '2', discountPct: 0 }],
        payments: [{ method: 'cash', amount: '2900.00' }],
      });

    const cur = await request(app).get(`${api}/pos-ops/shifts/current`).set(authed(token));
    expect(cur.body.data.expectedCash).toBe('7900.00');

    const closed = await request(app)
      .post(`${api}/pos-ops/shifts/${opened.body.data.id}/close`)
      .set(authed(token))
      .send({ countedCash: '7850.00', notes: 'Short Rs 50' });
    expect(closed.status).toBe(200);
    expect(closed.body.data.variance).toBe('-50.00');

    // Global search returns products cleanly.
    const found = await request(app).get(`${api}/search`).query({ q: 'Lanwa' }).set(authed(token));
    expect(found.status).toBe(200);
    expect(found.body.data.products.length).toBeGreaterThan(0);
  });
});
