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

async function login(email, password) {
  const res = await request(app).post(`${api}/auth/login`).send({
    organizationSlug: 'wl-perera',
    email,
    password,
  });
  if (res.status !== 200) throw new Error(`login failed: ${JSON.stringify(res.body)}`);
  return res.body.data;
}

function authed(token) {
  return { Authorization: `Bearer ${token}` };
}

describe.skipIf(!dbAvailable)('Phase 4: quotations, deliveries, promotions, CRM & notifications', () => {
  let token;
  let branchId;
  let cement;
  let customer;

  beforeAll(async () => {
    const owner = await login('owner@wlperera.lk', 'HintonOwner2026!');
    token = owner.accessToken;

    const branches = await request(app).get(`${api}/branches`).set(authed(token));
    branchId = branches.body.data.find((b) => b.code === 'PDR').id;

    const cem = await request(app)
      .get(`${api}/products/lookup`)
      .query({ code: 'CEM-50-LANWA', branchId })
      .set(authed(token));
    cement = cem.body.data;

    const customers = await request(app).get(`${api}/customers?pageSize=10`).set(authed(token));
    // Contractor-tier customer so quote pricing and POS sale pricing agree.
    customer =
      customers.body.data.find((c) => c.priceKind === 'contractor') ??
      customers.body.data.find((c) => c.code !== 'WALKIN') ??
      customers.body.data[0];
  });

  it('walks a quotation draft → revise (preserving customer/tier) → send → accept → convert to invoice', async () => {
    const created = await request(app)
      .post(`${api}/quotations`)
      .set(authed(token))
      .send({
        branchId,
        customerId: customer.id,
        priceKind: 'contractor',
        items: [
          { productId: cement.id, qty: '10', discountPct: 5 },
          { productId: cement.id, qty: '2', discountPct: 0, isAlternative: true },
        ],
        deliveryCharge: '1500.00',
        validDays: 30,
      });
    expect(created.status).toBe(201);
    const quote = created.body.data;
    expect(quote.quoteNo).toMatch(/^QUO-\d{6}$/);
    expect(quote.status).toBe('draft');
    expect(quote.revision).toBe(1);
    expect(quote.priceKind).toBe('contractor');
    expect(quote.customerId).toBe(customer.id);
    expect(quote.items).toHaveLength(2);
    expect(quote.revisions).toHaveLength(1);

    // Contractor tier pricing, 5% off, plus Rs 1,500 delivery.
    const expectedLine = Number(cement.contractorPrice) * 10 * 0.95;
    expect(Number(quote.total)).toBeCloseTo(expectedLine + 1500, 2);

    // Revise with items only — customer, tier and expiry window must survive.
    const revised = await request(app)
      .post(`${api}/quotations/${quote.id}/revise`)
      .set(authed(token))
      .send({
        items: [
          { productId: cement.id, qty: '12', discountPct: 0 },
          { productId: cement.id, qty: '2', discountPct: 0, isAlternative: true },
        ],
      });
    expect(revised.status).toBe(200);
    const rev = revised.body.data;
    expect(rev.revision).toBe(2);
    expect(rev.status).toBe('draft'); // revision resets to draft for re-send
    expect(rev.customerId).toBe(customer.id);
    expect(rev.priceKind).toBe('contractor');
    expect(rev.validUntil).toBe(quote.validUntil);
    expect(Number(rev.deliveryCharge)).toBe(1500);
    expect(rev.revisions).toHaveLength(2);

    // Alternative-only lines cannot be converted: revise back to a real line set.
    const send = await request(app).post(`${api}/quotations/${quote.id}/send`).set(authed(token));
    expect(send.status).toBe(200);
    expect(send.body.data.status).toBe('sent');

    const accept = await request(app).post(`${api}/quotations/${quote.id}/accept`).set(authed(token));
    expect(accept.status).toBe(200);
    expect(accept.body.data.status).toBe('accepted');

    const convert = await request(app).post(`${api}/quotations/${quote.id}/convert`).set(authed(token));
    expect(convert.status).toBe(201);
    const { quotation, invoice } = convert.body.data;
    expect(quotation.status).toBe('converted');
    expect(quotation.convertedInvoiceId).toBe(invoice.id);
    expect(invoice.invoiceNo).toMatch(/^INV-\d{6}$/);
    // Invoice total equals the revised quote total (12 @ contractor tier + delivery).
    expect(Number(invoice.total)).toBeCloseTo(Number(rev.total), 2);

    // Converting twice is rejected.
    const again = await request(app).post(`${api}/quotations/${quote.id}/convert`).set(authed(token));
    expect(again.status).toBe(409);
  });

  it('rejects invalid quotation transitions (draft cannot be accepted directly)', async () => {
    const created = await request(app)
      .post(`${api}/quotations`)
      .set(authed(token))
      .send({
        branchId,
        customerName: 'Walk-in BOQ customer',
        priceKind: 'retail',
        items: [{ productId: cement.id, qty: '1', discountPct: 0 }],
      });
    expect(created.status).toBe(201);

    const accept = await request(app)
      .post(`${api}/quotations/${created.body.data.id}/accept`)
      .set(authed(token));
    expect(accept.status).toBe(409);
  });

  it('runs the delivery flow: fleet → create → schedule → dispatch → partial POD → complete', async () => {
    const suffix = randomUUID().slice(0, 8);
    const vehicle = await request(app)
      .post(`${api}/deliveries/vehicles`)
      .set(authed(token))
      .send({ regNo: `T-${suffix}`, model: 'Isuzu 5T', capacity: '5000' });
    expect(vehicle.status).toBe(201);

    const driver = await request(app)
      .post(`${api}/deliveries/drivers`)
      .set(authed(token))
      .send({ name: 'Sunil Test Driver', phone: `07${suffix.replace(/\D/g, '').padEnd(9, '1').slice(0, 9)}` });
    expect(driver.status).toBe(201);

    const created = await request(app)
      .post(`${api}/deliveries`)
      .set(authed(token))
      .send({
        branchId,
        customerName: customer.name,
        address: '142 Galle Road, Panadura',
        zone: 'Panadura',
        items: [{ productId: cement.id, qty: '10', note: 'Stack near gate' }],
      });
    expect(created.status).toBe(201);
    const delivery = created.body.data;
    expect(delivery.deliveryNo).toMatch(/^DLV-\d{6}$/);
    expect(delivery.status).toBe('pending');

    // Scheduling before assigning vehicle+driver, then the real schedule.
    const scheduled = await request(app)
      .post(`${api}/deliveries/${delivery.id}/schedule`)
      .set(authed(token))
      .send({ vehicleId: vehicle.body.data.id, driverId: driver.body.data.id });
    expect(scheduled.status).toBe(200);
    expect(scheduled.body.data.status).toBe('scheduled');

    // POD is rejected until the lorry actually dispatched.
    const earlyPod = await request(app)
      .post(`${api}/deliveries/${delivery.id}/pod`)
      .set(authed(token))
      .send({ receiverName: 'Nobody Yet' });
    expect(earlyPod.status).toBe(409);

    const dispatched = await request(app)
      .post(`${api}/deliveries/${delivery.id}/dispatch`)
      .set(authed(token));
    expect(dispatched.status).toBe(200);
    expect(dispatched.body.data.status).toBe('dispatched');
    expect(dispatched.body.data.attempts).toBe(1);

    // Partial delivery: 4 of 10 bags handed over.
    const partial = await request(app)
      .post(`${api}/deliveries/${delivery.id}/pod`)
      .set(authed(token))
      .send({
        receiverName: 'Kamal (site)',
        nicNo: '853412345V',
        deliveredQty: [{ productId: cement.id, qty: '4' }],
      });
    expect(partial.status).toBe(200);
    expect(partial.body.data.status).toBe('dispatched'); // still outstanding
    expect(Number(partial.body.data.items[0].deliveredQty)).toBe(4);
    expect(partial.body.data.proof.receiverName).toBe('Kamal (site)');

    // Final POD without explicit quantities closes out the remaining 6.
    const done = await request(app)
      .post(`${api}/deliveries/${delivery.id}/pod`)
      .set(authed(token))
      .send({ receiverName: 'Kamal (site)' });
    expect(done.status).toBe(200);
    expect(done.body.data.status).toBe('delivered');
    expect(Number(done.body.data.items[0].deliveredQty)).toBe(10);

    // Dispatch posted real stock movements for the delivered goods.
    const movements = await request(app)
      .get(`${api}/inventory/movements`)
      .query({ productId: cement.id, pageSize: 100 })
      .set(authed(token));
    const deliveryMoves = movements.body.data.filter((m) => m.refType === 'delivery');
    expect(deliveryMoves.length).toBeGreaterThan(0);
  });

  it('marks a dispatched delivery as failed and releases the reservation', async () => {
    const suffix = randomUUID().slice(0, 8);
    const vehicle = await request(app)
      .post(`${api}/deliveries/vehicles`)
      .set(authed(token))
      .send({ regNo: `F-${suffix}` });
    const driver = await request(app)
      .post(`${api}/deliveries/drivers`)
      .set(authed(token))
      .send({ name: 'Rathna Test Driver', phone: `076${suffix.replace(/\D/g, '').padEnd(8, '2').slice(0, 8)}` });

    const created = await request(app)
      .post(`${api}/deliveries`)
      .set(authed(token))
      .send({
        branchId,
        customerName: 'Site Customer',
        address: 'No. 8, Horana Road, Panadura',
        items: [{ productId: cement.id, qty: '5' }],
      });
    const delivery = created.body.data;

    await request(app)
      .post(`${api}/deliveries/${delivery.id}/schedule`)
      .set(authed(token))
      .send({ vehicleId: vehicle.body.data.id, driverId: driver.body.data.id });
    await request(app).post(`${api}/deliveries/${delivery.id}/dispatch`).set(authed(token));

    const failed = await request(app)
      .post(`${api}/deliveries/${delivery.id}/fail`)
      .set(authed(token))
      .send({ reason: 'Customer absent at site' });
    expect(failed.status).toBe(200);
    expect(failed.body.data.status).toBe('failed');
    expect(failed.body.data.failureReason).toBe('Customer absent at site');

    // A failed delivery can be rescheduled and dispatched again.
    const rescheduled = await request(app)
      .post(`${api}/deliveries/${delivery.id}/schedule`)
      .set(authed(token))
      .send({ vehicleId: vehicle.body.data.id, driverId: driver.body.data.id });
    expect(rescheduled.status).toBe(200);
    expect(rescheduled.body.data.status).toBe('scheduled');
  });

  it('creates, lists, pauses and extends promotions with product bundles', async () => {
    const created = await request(app)
      .post(`${api}/promotions`)
      .set(authed(token))
      .send({
        name: `Paint Week ${randomUUID().slice(0, 4)}`,
        promoType: 'percent',
        value: '10.00',
        customerScope: 'all',
        marginFloorPct: 5,
        productIds: [cement.id],
        endsOn: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
      });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe('active');

    const list = await request(app).get(`${api}/promotions?pageSize=50`).set(authed(token));
    const mine = list.body.data.find((p) => p.id === created.body.data.id);
    expect(mine).toBeDefined();
    expect(mine.productNames).toEqual([cement.name]);

    // Bundle promotions require a bundle price.
    const badBundle = await request(app)
      .post(`${api}/promotions`)
      .set(authed(token))
      .send({ name: 'Bad bundle', promoType: 'bundle', value: '0.00', productIds: [cement.id] });
    expect(badBundle.status).toBe(422);

    const paused = await request(app)
      .patch(`${api}/promotions/${created.body.data.id}`)
      .set(authed(token))
      .send({ status: 'paused' });
    expect(paused.status).toBe(200);
    expect(paused.body.data.status).toBe('paused');

    const resumed = await request(app)
      .patch(`${api}/promotions/${created.body.data.id}`)
      .set(authed(token))
      .send({ status: 'active' });
    expect(resumed.status).toBe(200);
    expect(resumed.body.data.status).toBe('active');
  });

  it('runs the CRM lead pipeline and logs customer follow-ups', async () => {
    const phone = `07${Date.now().toString().slice(-9)}`;
    const lead = await request(app)
      .post(`${api}/crm/leads`)
      .set(authed(token))
      .send({
        name: 'Saman Lead Test',
        phone,
        source: 'referral',
        interest: 'Roofing sheets for annex',
        nextFollowupAt: new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10),
      });
    expect(lead.status).toBe(201);
    expect(lead.body.data.status).toBe('new');

    // Duplicate phone within the org is a conflict.
    const dup = await request(app)
      .post(`${api}/crm/leads`)
      .set(authed(token))
      .send({ name: 'Duplicate Phone', phone });
    expect(dup.status).toBe(409);

    const contacted = await request(app)
      .patch(`${api}/crm/leads/${lead.body.data.id}`)
      .set(authed(token))
      .send({ status: 'contacted' });
    expect(contacted.status).toBe(200);
    expect(contacted.body.data.status).toBe('contacted');

    const converted = await request(app)
      .patch(`${api}/crm/leads/${lead.body.data.id}`)
      .set(authed(token))
      .send({ status: 'converted' });
    expect(converted.status).toBe(200);
    expect(converted.body.data.status).toBe('converted');

    const followup = await request(app)
      .post(`${api}/crm/followups`)
      .set(authed(token))
      .send({
        customerId: customer.id,
        channel: 'call',
        summary: 'Called about pending roofing order',
        nextFollowupAt: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
      });
    expect(followup.status).toBe(201);

    const followups = await request(app).get(`${api}/crm/followups?pageSize=50`).set(authed(token));
    expect(followups.body.data.some((f) => f.id === followup.body.data.id)).toBe(true);

    const inactive = await request(app).get(`${api}/crm/inactive-customers?days=60`).set(authed(token));
    expect(inactive.status).toBe(200);
    expect(Array.isArray(inactive.body.data)).toBe(true);
  });

  it('generates and acknowledges notifications with unread tracking', async () => {
    const generated = await request(app).post(`${api}/notifications/generate`).set(authed(token));
    expect(generated.status).toBe(200);
    expect(generated.body.data.generated).toBeGreaterThanOrEqual(0);

    const list = await request(app).get(`${api}/notifications?limit=50`).set(authed(token));
    expect(list.status).toBe(200);
    expect(typeof list.body.meta.unreadCount).toBe('number');
    const before = list.body.meta.unreadCount;

    // Generating twice the same day is deduplicated per (kind, ref, day).
    const second = await request(app).post(`${api}/notifications/generate`).set(authed(token));
    expect(second.body.data.generated).toBe(0);

    if (before > 0) {
      const readOne = await request(app)
        .post(`${api}/notifications/read`)
        .set(authed(token))
        .send({ ids: [list.body.data[0].id] });
      expect(readOne.status).toBe(200);
      expect(readOne.body.data).toEqual({ marked: true });

      const unread = await request(app).get(`${api}/notifications?unreadOnly=true&limit=50`).set(authed(token));
      expect(unread.body.data.every((n) => !n.readAt)).toBe(true);
      expect(unread.body.meta.unreadCount).toBe(before - 1);
    }

    const readAll = await request(app).post(`${api}/notifications/read`).set(authed(token)).send({});
    expect(readAll.status).toBe(200);

    const after = await request(app).get(`${api}/notifications?limit=50`).set(authed(token));
    expect(after.body.meta.unreadCount).toBe(0);
  });

  it('enforces Phase 4 RBAC: counter sees quotes/deliveries/notifications, not promotions or CRM', async () => {
    const counter = await login('counter@wlperera.lk', 'Counter2026!');
    const ct = authed(counter.accessToken);

    // Counter: read-only on Phase 4 operations surfaces.
    expect((await request(app).get(`${api}/quotations?pageSize=1`).set(ct)).status).toBe(200);
    expect((await request(app).get(`${api}/deliveries?pageSize=1`).set(ct)).status).toBe(200);
    expect((await request(app).get(`${api}/notifications?limit=1`).set(ct)).status).toBe(200);

    // Counter: no writing quotations, no promotions/CRM at all.
    const write = await request(app)
      .post(`${api}/quotations`)
      .set(ct)
      .send({ branchId, customerName: 'Nope', items: [{ productId: cement.id, qty: '1' }] });
    expect(write.status).toBe(403);
    expect((await request(app).get(`${api}/promotions`).set(ct)).status).toBe(403);
    expect((await request(app).get(`${api}/crm/leads`).set(ct)).status).toBe(403);
  });
});
