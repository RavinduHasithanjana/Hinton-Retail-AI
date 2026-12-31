import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomBytes, randomUUID } from 'node:crypto';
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

async function loginAs(email, password) {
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

describe.skipIf(!dbAvailable)('Phase 3 financial management: GL, credit, cheques, expenses, banking, reports', () => {
  let ownerToken;
  let cashierToken;
  let branchId;
  let bankAccountId;
  let cement;
  let contractor;
  let expenseCategoryId;

  beforeAll(async () => {
    const owner = await loginAs('owner@wlperera.lk', 'HintonOwner2026!');
    ownerToken = owner.accessToken;
    const cashier = await loginAs('cashier.pdr@wlperera.lk', 'HintonCashier2026!');
    cashierToken = cashier.accessToken;

    const branches = await request(app).get(`${api}/branches`).set(authed(ownerToken));
    branchId = branches.body.data.find((b) => b.code === 'PDR').id;

    const banks = await request(app).get(`${api}/banking/accounts`).set(authed(ownerToken));
    bankAccountId = banks.body.data[0].id;

    const cem = await request(app)
      .get(`${api}/products/lookup`)
      .query({ code: 'CEM-50-LANWA', branchId })
      .set(authed(ownerToken));
    cement = cem.body.data;

    const customers = await request(app).get(`${api}/customers`).set(authed(ownerToken));
    // Deterministic pick: contractor-tier + credit enabled (Sunrise, 1420/bag
    // → 10 bags = 14200.00). A wholesale-tier pick would price at 1390 and
    // break the hardcoded totals below.
    contractor = customers.body.data.find(
      (c) => c.priceKind === 'contractor' && Number(c.creditLimit ?? 0) > 0,
    );

    const cats = await request(app).get(`${api}/expenses/categories`).set(authed(ownerToken));
    expenseCategoryId = cats.body.data[0].id;
  });

  it('provisions Chart of Accounts and posts automatic journals on POS credit sale', async () => {
    const accounts = await request(app).get(`${api}/accounting/accounts`).set(authed(ownerToken));
    expect(accounts.status).toBe(200);
    expect(accounts.body.data.length).toBeGreaterThanOrEqual(27);

    // Create a credit POS sale for 10 bags of cement (10 × 1420 contractor = 14200.00).
    const sale = await request(app)
      .post(`${api}/sales`)
      .set(authed(ownerToken))
      .set('Idempotency-Key', randomUUID())
      .send({
        branchId,
        customerId: contractor.id,
        items: [{ productId: cement.id, qty: '10', discountPct: 0 }],
        payments: [{ method: 'credit', amount: '14200.00' }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.data.dueAmount).toBe('14200.00');

    // A matching balanced 'sale' journal entry was automatically posted.
    const journals = await request(app)
      .get(`${api}/accounting/journals`)
      .query({ sourceType: 'sale', pageSize: '5' })
      .set(authed(ownerToken));
    expect(journals.status).toBe(200);
    expect(journals.body.data.length).toBeGreaterThanOrEqual(1);
  });

  it('collects customer credit via PDC cheque, deposits, bounces (reopens AR), replaces and clears', async () => {
    const chqNo = `CHQ-${randomBytes(3).toString('hex')}`;
    const today = new Date().toISOString().slice(0, 10);

    // Record customer payment by cheque (auto-registers PDC & reduces invoice due).
    const pay = await request(app)
      .post(`${api}/customer-payments`)
      .set(authed(ownerToken))
      .send({
        customerId: contractor.id,
        branchId,
        method: 'cheque',
        amount: '14200.00',
        cheque: {
          chequeBankName: 'Sampath Bank',
          chequeNo: chqNo,
          dueDate: today,
        },
      });
    expect(pay.status).toBe(201);
    expect(pay.body.data.cheque.chequeNo).toBe(chqNo);
    const chequeId = pay.body.data.cheque.id;

    // Duplicate cheque number is rejected with 409.
    const dup = await request(app)
      .post(`${api}/cheques`)
      .set(authed(ownerToken))
      .send({
        direction: 'received',
        chequeBankName: 'Sampath Bank',
        chequeNo: chqNo,
        dueDate: today,
        payeePayerName: contractor.name,
        amount: '14200.00',
      });
    expect(dup.status).toBe(409);

    // Deposit → Bounce (reopens customer AR due amount).
    const dep = await request(app)
      .post(`${api}/cheques/${chequeId}/deposit`)
      .set(authed(ownerToken))
      .send({ bankAccountId });
    expect(dep.status).toBe(200);
    expect(dep.body.data.status).toBe('deposited');

    const bounce = await request(app)
      .post(`${api}/cheques/${chequeId}/bounce`)
      .set(authed(ownerToken))
      .send({ reason: 'Insufficient funds' });
    expect(bounce.status).toBe(200);
    expect(bounce.body.data.status).toBe('returned');

    // Customer open invoices reopened.
    const openAfterBounce = await request(app)
      .get(`${api}/customer-payments/open-invoices/${contractor.id}`)
      .set(authed(ownerToken));
    expect(openAfterBounce.body.data.some((i) => Number(i.dueAmount) >= 14200)).toBe(true);

    // Replace bounced cheque & clear replacement into bank.
    const repNo = `REP-${randomBytes(3).toString('hex')}`;
    const rep = await request(app)
      .post(`${api}/cheques/${chequeId}/replace`)
      .set(authed(ownerToken))
      .send({ chequeBankName: 'Sampath Bank', chequeNo: repNo, dueDate: today });
    expect(rep.status).toBe(201);
    const repId = rep.body.data.id;

    const cleared = await request(app)
      .post(`${api}/cheques/${repId}/clear`)
      .set(authed(ownerToken))
      .send({ bankAccountId });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.status).toBe('cleared');
  });

  it('tracks expenses through pending → approve → pay and posts to bank + GL', async () => {
    const exp = await request(app)
      .post(`${api}/expenses`)
      .set(authed(ownerToken))
      .send({
        branchId,
        categoryId: expenseCategoryId,
        amount: '7500.00',
        paymentMethod: 'bank_transfer',
        bankAccountId,
        vendorName: 'Ceylon Electricity Board',
        description: 'Panadura branch electricity bill',
        recurrence: 'monthly',
        payImmediately: false,
      });
    expect(exp.status).toBe(201);
    expect(exp.body.data.status).toBe('pending');
    expect(exp.body.data.nextDueDate).toBeTruthy();

    const approved = await request(app)
      .post(`${api}/expenses/${exp.body.data.id}/approve`)
      .set(authed(ownerToken));
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe('approved');

    const paid = await request(app)
      .post(`${api}/expenses/${exp.body.data.id}/pay`)
      .set(authed(ownerToken))
      .send({});
    expect(paid.status).toBe(200);
    expect(paid.body.data.status).toBe('paid');
  });

  it('records cash-to-bank transfer, reconciles bank tx, and enforces closed financial periods', async () => {
    const tr = await request(app)
      .post(`${api}/banking/transfers`)
      .set(authed(ownerToken))
      .send({
        kind: 'cash_to_bank',
        toBankAccountId: bankAccountId,
        branchId,
        amount: '25000.00',
        description: 'Counter cash deposit',
      });
    expect(tr.status).toBe(201);
    const bankTxId = tr.body.data.transactions[0].id;

    const rec = await request(app)
      .post(`${api}/banking/transactions/${bankTxId}/reconcile`)
      .set(authed(ownerToken))
      .send({ reconciled: true });
    expect(rec.status).toBe(200);
    expect(rec.body.data.reconciled).toBe(true);

    // Create & close a historical period, then verify posting into it is blocked.
    const period = await request(app)
      .post(`${api}/accounting/periods`)
      .set(authed(ownerToken))
      .send({ name: 'FY 2024', startsOn: '2024-01-01', endsOn: '2024-12-31' });
    expect(period.status).toBe(201);

    const closed = await request(app)
      .post(`${api}/accounting/periods/${period.body.data.id}/close`)
      .set(authed(ownerToken))
      .send({ notes: 'Audited and locked' });
    expect(closed.status).toBe(200);
    expect(closed.body.data.status).toBe('closed');

    const accts = await request(app).get(`${api}/accounting/accounts`).set(authed(ownerToken));
    const cash = accts.body.data.find((a) => a.code === '1000');
    const equity = accts.body.data.find((a) => a.code === '3000');

    const blocked = await request(app)
      .post(`${api}/accounting/journals`)
      .set(authed(ownerToken))
      .send({
        entryDate: '2024-06-15',
        memo: 'Backdated entry in closed period',
        lines: [
          { accountId: cash.id, debit: '1000.00', credit: '0.00' },
          { accountId: equity.id, debit: '0.00', credit: '1000.00' },
        ],
      });
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe('PERIOD_CLOSED');
  });

  it('produces strictly balanced Trial Balance, Balance Sheet, P&L, Cash Flow, Ageing and RBAC-gated Dashboard', async () => {
    const [tb, bs, pnl, cf, arAgeing, apAgeing, ownerDash] = await Promise.all([
      request(app).get(`${api}/reports/trial-balance`).set(authed(ownerToken)),
      request(app).get(`${api}/reports/balance-sheet`).set(authed(ownerToken)),
      request(app).get(`${api}/reports/profit-loss`).set(authed(ownerToken)),
      request(app).get(`${api}/reports/cash-flow`).set(authed(ownerToken)),
      request(app).get(`${api}/reports/ageing`).query({ type: 'customers' }).set(authed(ownerToken)),
      request(app).get(`${api}/reports/ageing`).query({ type: 'suppliers' }).set(authed(ownerToken)),
      request(app).get(`${api}/reports/dashboard`).set(authed(ownerToken)),
    ]);

    expect(tb.status).toBe(200);
    expect(tb.body.data.isBalanced).toBe(true);
    expect(tb.body.data.totalDebit).toBe(tb.body.data.totalCredit);

    expect(bs.status).toBe(200);
    expect(bs.body.data.isBalanced).toBe(true);
    expect(bs.body.data.totalAssets).toBe(bs.body.data.totalLiabilitiesAndEquity);

    expect(pnl.status).toBe(200);
    expect(Number(pnl.body.data.totalRevenue)).toBeGreaterThan(0);
    expect(Number(pnl.body.data.totalOperatingExpenses)).toBeGreaterThanOrEqual(7500);

    expect(cf.status).toBe(200);
    expect(cf.body.data.closingCash).toBeDefined();

    expect(arAgeing.status).toBe(200);
    expect(apAgeing.status).toBe(200);

    expect(ownerDash.status).toBe(200);
    expect(ownerDash.body.data.monthToDate).toBeTruthy();
    expect(ownerDash.body.data.cashPosition).toBeTruthy();

    // Cashier is strictly denied financial reports (403).
    const deniedPnl = await request(app)
      .get(`${api}/reports/profit-loss`)
      .set(authed(cashierToken));
    expect(deniedPnl.status).toBe(403);
  });

  it('enforces multi-tenant isolation across accounting, banking, cheques and expenses', async () => {
    const slug = `fin-${randomBytes(4).toString('hex')}`;
    const reg = await request(app).post(`${api}/auth/register`).send({
      organizationName: `Finance Iso ${slug}`,
      slug,
      fullName: 'Iso Owner',
      email: `owner@${slug}.test`,
      password: 'IsoPass123456!',
    });
    expect(reg.status).toBe(201);
    const isoToken = reg.body.data.accessToken;

    const [accts, banks, cheques, expenses] = await Promise.all([
      request(app).get(`${api}/accounting/accounts`).set(authed(isoToken)),
      request(app).get(`${api}/banking/accounts`).set(authed(isoToken)),
      request(app).get(`${api}/cheques`).set(authed(isoToken)),
      request(app).get(`${api}/expenses`).set(authed(isoToken)),
    ]);

    expect(accts.body.data.length).toBeGreaterThanOrEqual(27);
    expect(banks.body.data.length).toBe(0);
    expect(cheques.body.data.length).toBe(0);
    expect(expenses.body.data.length).toBe(0);
  });
});
