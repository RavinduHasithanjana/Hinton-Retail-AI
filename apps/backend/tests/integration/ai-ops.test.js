import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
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

describe.skipIf(!dbAvailable)('Phase 6: Hinton AI — tools, chat, recommendations & reports', () => {
  let token;
  let orgId;
  let warehouseId;
  let reorderProduct;

  beforeAll(async () => {
    const owner = await login('owner@wlperera.lk', 'HintonOwner2026!');
    token = owner.accessToken;

    const org = await pool.systemQuery(
      `SELECT o.id FROM organizations o WHERE o.slug = 'wl-perera' LIMIT 1`,
    );
    orgId = org.rows[0].id;

    const warehouses = await request(app).get(`${api}/inventory/warehouses`).set(authed(token));
    warehouseId = (warehouses.body.data.find((w) => w.code.startsWith('PDR')) ?? warehouses.body.data[0]).id;

    // A product with a real reorder threshold for the proposal test.
    const ctx = { organizationId: orgId, userId: null };
    const pick = await pool.query(
      ctx,
      `SELECT id, sku FROM products
        WHERE organization_id = $1 AND is_active AND min_stock_level > 0
        ORDER BY min_stock_level DESC LIMIT 1`,
      [orgId],
    );
    reorderProduct = pick.rows[0];
  });

  it('lists the RBAC-filtered tool catalog and executes a tool with full audit logging', async () => {
    const catalogRes = await request(app).get(`${api}/ai/tools`).set(authed(token));
    expect(catalogRes.status).toBe(200);
    const catalog = catalogRes.body.data;
    expect(catalog.length).toBeGreaterThanOrEqual(15);
    expect(catalog.some((t) => t.name === 'sales_summary')).toBe(true);
    expect(catalog.some((t) => t.name === 'reorder_recommendation')).toBe(true);

    // Direct execution of a deterministic tool.
    const exec = await request(app)
      .post(`${api}/ai/tools/sales_summary/execute`)
      .set(authed(token))
      .send({ arguments: { period: 'today' } });
    expect(exec.status).toBe(200);
    expect(exec.body.data.answer).toContain('Sales today');
    expect(exec.body.data.answerKind).toBe('actuals');
    expect(exec.body.data.rowCount).toBeGreaterThanOrEqual(0);

    // The execution must be logged to ai_tool_logs with rows + latency.
    const ctx = { organizationId: orgId, userId: null };
    const logs = await pool.query(
      ctx,
      `SELECT tool_name, row_count, latency_ms FROM ai_tool_logs
        WHERE organization_id = $1 AND tool_name = 'sales_summary'
        ORDER BY created_at DESC LIMIT 1`,
      [orgId],
    );
    expect(logs.rows.length).toBe(1);
    expect(logs.rows[0].row_count).toBeGreaterThanOrEqual(0);
    expect(logs.rows[0].latency_ms).toBeGreaterThanOrEqual(0);
  });

  it('answers a chat turn via the deterministic planner and persists the exchange', async () => {
    const created = await request(app)
      .post(`${api}/ai/conversations`)
      .set(authed(token))
      .send({ title: 'Owner morning check' });
    expect(created.status).toBe(201);

    // SSE endpoint: the full stream should contain the user echo, the tool
    // event and the final answer.
    const chat = await request(app)
      .post(`${api}/ai/conversations/${created.body.data.id}/messages`)
      .set(authed(token))
      .send({ content: 'How were sales today?' });
    expect(chat.status).toBe(200);
    expect(chat.headers['content-type']).toMatch(/text\/event-stream/);
    expect(chat.text).toContain('event: user');
    expect(chat.text).toContain('sales_summary');
    expect(chat.text).toContain('event: answer');

    // Persisted exchange carries the answer kind and the tool call.
    const detail = await request(app)
      .get(`${api}/ai/conversations/${created.body.data.id}`)
      .set(authed(token));
    expect(detail.status).toBe(200);
    const messages = detail.body.data.messages;
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[1].role).toBe('assistant');
    expect(messages[1].answerKind).toBe('actuals');
    expect(messages[1].toolCalls[0].tool).toBe('sales_summary');

    // Unknown questions get a capability explanation, not a hallucination.
    const fallback = await request(app)
      .post(`${api}/ai/conversations/${created.body.data.id}/messages`)
      .set(authed(token))
      .send({ content: 'What is the meaning of life?' });
    expect(fallback.status).toBe(200);
    expect(fallback.text).toContain('event: answer');
    expect(fallback.text).toContain('live data');
  });

  it('files reorder proposals for low stock and requires human approval to settle them', async () => {
    // Drain a product below its minimum level deterministically.
    const ctx = { organizationId: orgId, userId: null };
    const prodRow = await pool.query(
      ctx,
      `SELECT p.min_stock_level,
              COALESCE((SELECT ib.qty_on_hand FROM inventory_balances ib
                 WHERE ib.product_id = p.id AND ib.warehouse_id = $2), 0) AS qty_on_hand
         FROM products p WHERE p.organization_id = $1 AND p.id = $3`,
      [orgId, warehouseId, reorderProduct.id],
    );
    const targetQty = Math.max(Number(prodRow.rows[0].min_stock_level) - 5, 0);
    if (Number(prodRow.rows[0].qty_on_hand) !== targetQty) {
      const adjust = await request(app)
        .post(`${api}/inventory/adjustments`)
        .set(authed(token))
        .send({
          productId: reorderProduct.id,
          warehouseId,
          newQty: String(targetQty),
          reason: 'AI test: simulate stock running low',
        });
      expect(adjust.status).toBe(200);
    }

    // The reorder tool computes proposals from demand and files them PENDING.
    const exec = await request(app)
      .post(`${api}/ai/tools/reorder_recommendation/execute`)
      .set(authed(token))
      .send({ arguments: {} });
    expect(exec.status).toBe(200);
    expect(exec.body.data.answerKind).toBe('recommendation');
    const proposals = exec.body.data.data;
    expect(proposals.length).toBeGreaterThanOrEqual(1);
    const lowStockProposal = proposals.find((p) => p.sku === reorderProduct.sku);
    expect(lowStockProposal).toBeDefined();
    expect(Number(lowStockProposal.proposedQty)).toBeGreaterThan(0);

    const pending = await request(app)
      .get(`${api}/ai/recommendations`)
      .query({ status: 'pending', pageSize: 50 })
      .set(authed(token));
    expect(pending.status).toBe(200);
    const row = pending.body.data.find(
      (r) => r.kind === 'reorder' && r.payload.sku === reorderProduct.sku,
    );
    expect(row).toBeDefined();

    // Approve the proposal — the human decision is the only mutation path.
    const approve = await request(app)
      .post(`${api}/ai/recommendations/${row.id}/approve`)
      .set(authed(token))
      .send({});
    expect(approve.status).toBe(200);
    expect(approve.body.data.status).toBe('approved');

    // Deciding twice is rejected.
    const again = await request(app)
      .post(`${api}/ai/recommendations/${row.id}/reject`)
      .set(authed(token))
      .send({});
    expect(again.status).toBe(409);

    // A fresh run creates a NEW pending proposal which we then reject.
    const exec2 = await request(app)
      .post(`${api}/ai/tools/reorder_recommendation/execute`)
      .set(authed(token))
      .send({ arguments: {} });
    expect(exec2.status).toBe(200);
    const pending2 = await request(app)
      .get(`${api}/ai/recommendations`)
      .query({ status: 'pending', pageSize: 50 })
      .set(authed(token));
    const row2 = pending2.body.data.find(
      (r) => r.kind === 'reorder' && r.payload.sku === reorderProduct.sku,
    );
    expect(row2).toBeDefined();
    const reject = await request(app)
      .post(`${api}/ai/recommendations/${row2.id}/reject`)
      .set(authed(token))
      .send({ note: 'Stock arrives Monday from Lanwa' });
    expect(reject.status).toBe(200);
    expect(reject.body.data.status).toBe('rejected');
  });

  it('generates automated business reports with RBAC-trimmed sections', async () => {
    const gen = await request(app)
      .post(`${api}/ai/reports/generate`)
      .set(authed(token))
      .send({ period: 'daily' });
    expect(gen.status).toBe(201);
    expect(gen.body.data.title).toMatch(/^Daily Report —/);

    const list = await request(app).get(`${api}/ai/reports`).set(authed(token));
    expect(list.status).toBe(200);
    expect(list.body.data.some((r) => r.id === gen.body.data.conversationId)).toBe(true);

    const detail = await request(app)
      .get(`${api}/ai/conversations/${gen.body.data.conversationId}`)
      .set(authed(token));
    const msg = detail.body.data.messages.at(-1);
    expect(msg.answerKind).toBe('actuals');
    expect(msg.content).toContain('Sales today');
    expect(msg.toolCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('locks the whole AI surface away from the counter role', async () => {
    const counter = await login('counter@wlperera.lk', 'Counter2026!');

    const convs = await request(app).get(`${api}/ai/conversations`).set(authed(counter.accessToken));
    expect(convs.status).toBe(403);

    const chat = await request(app)
      .post(`${api}/ai/tools/sales_summary/execute`)
      .set(authed(counter.accessToken))
      .send({ arguments: {} });
    expect(chat.status).toBe(403);

    const recs = await request(app).get(`${api}/ai/recommendations`).set(authed(counter.accessToken));
    expect(recs.status).toBe(403);
  });
});
