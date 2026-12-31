/**
 * Customers module — profiles, credit terms and outstanding balances.
 * Credit fields (credit_limit, outstanding, credit_days) require
 * customers.credit.view; cashiers see only identity and price tier.
 */
import { Router } from 'express';
import {
  createCustomerSchema,
  customerQuerySchema,
  idParamSchema,
  updateCustomerSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';

class CustomerRepository {
  /** Single statement (WAN-friendly): rows + total via COUNT(*) OVER(). */
  async list(ctx, { search, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE c.organization_id = $1 AND c.is_active`;
    if (search) {
      const like = `%${search.toLowerCase()}%`;
      params.push(like);
      where += ` AND (lower(c.name) LIKE $2 OR c.phone LIKE $2 OR lower(c.code) LIKE $2)`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT c.id, c.code, c.customer_type, c.name, c.phone, c.email, c.address,
              c.price_kind, c.credit_limit, c.credit_days, c.loyalty_points, c.notes,
              COALESCE(o.outstanding, 0) AS outstanding,
              COALESCE(o.invoice_count, 0) AS open_invoices,
              COUNT(*) OVER() AS _total
         FROM customers c
         LEFT JOIN (
           SELECT customer_id, SUM(due_amount) AS outstanding, COUNT(*) AS invoice_count
             FROM sales_invoices
            WHERE organization_id = $1 AND status = 'completed' AND due_amount > 0
            GROUP BY customer_id
         ) o ON o.customer_id = c.id
        ${where}
        ORDER BY c.name
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const total = rows.length > 0 ? Number(rows[0]._total) : 0;
    for (const r of rows) delete r._total;
    return {
      rows,
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    };
  }

  async findById(ctx, id) {
    const { rows } = await query(
      ctx,
      `SELECT c.*, COALESCE(
                (SELECT SUM(due_amount) FROM sales_invoices
                  WHERE customer_id = c.id AND status = 'completed' AND due_amount > 0), 0
              ) AS outstanding
         FROM customers c
        WHERE c.organization_id = $1 AND c.id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  async nextCode(client, organizationId) {
    // Customer codes are org-wide; borrow the first branch's sequence slot.
    const { rows } = await client.query(
      `SELECT s.branch_id, s.next_val
         FROM document_sequences s
        WHERE s.organization_id = $1 AND s.kind = 'customer'
        ORDER BY s.branch_id
        LIMIT 1
        FOR UPDATE`,
      [organizationId],
    );
    let branchId;
    let nextVal;
    if (rows[0]) {
      branchId = rows[0].branch_id;
      nextVal = Number(rows[0].next_val);
      await client.query(
        `UPDATE document_sequences SET next_val = next_val + 1
          WHERE organization_id = $1 AND branch_id = $2 AND kind = 'customer'`,
        [organizationId, branchId],
      );
    } else {
      const firstBranch = await client.query(
        `SELECT id FROM branches WHERE organization_id = $1 ORDER BY code LIMIT 1`,
        [organizationId],
      );
      branchId = firstBranch.rows[0]?.id;
      nextVal = 1;
      await client.query(
        `INSERT INTO document_sequences (organization_id, branch_id, kind, next_val)
         VALUES ($1, $2, 'customer', 2)
         ON CONFLICT (organization_id, branch_id, kind)
           DO UPDATE SET next_val = document_sequences.next_val + 1`,
        [organizationId, branchId],
      );
    }
    return `CU-${String(nextVal).padStart(4, '0')}`;
  }

  async create(ctx, input) {
    return tx(ctx, async (client) => {
      const code = await this.nextCode(client, ctx.organizationId);
      const { rows } = await client.query(
        `INSERT INTO customers
           (organization_id, code, customer_type, name, phone, email, address,
            price_kind, credit_limit, credit_days, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [ctx.organizationId, code, input.customerType, input.name, input.phone ?? null,
          input.email ?? null, input.address ?? null, input.priceKind,
          input.creditLimit, input.creditDays, input.notes ?? null],
      );
      return rows[0];
    });
  }

  async update(ctx, id, patch) {
    const fields = Object.keys(patch);
    if (fields.length === 0) return this.findById(ctx, id);
    const sets = fields.map((f, i) => `${f} = $${i + 3}`).join(', ');
    const { rows } = await query(
      ctx,
      `UPDATE customers SET ${sets}, updated_at = now()
        WHERE organization_id = $1 AND id = $2
        RETURNING *`,
      [ctx.organizationId, id, ...fields.map((f) => patch[f])],
    );
    return rows[0] ?? null;
  }
}

class CustomerService {
  constructor({ repository = new CustomerRepository() } = {}) {
    this.repo = repository;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  // Rows are still snake_case here (camelCase conversion happens at res.json).
  #gateCredit(customer, canSeeCredit) {
    if (canSeeCredit) return customer;
    const safe = { ...customer };
    delete safe.credit_limit;
    delete safe.credit_days;
    delete safe.outstanding;
    delete safe.open_invoices;
    return safe;
  }

  async list({ auth, search, page, pageSize }) {
    const { rows, pagination } = await this.repo.list(this.#ctx(auth), {
      search, page, pageSize,
    });
    const canSeeCredit = auth.permissions.has('customers.credit.view');
    return { rows: rows.map((c) => this.#gateCredit(c, canSeeCredit)), pagination };
  }

  async get({ auth, customerId }) {
    const customer = await this.repo.findById(this.#ctx(auth), customerId);
    if (!customer) throw notFound('Customer not found');
    return this.#gateCredit(customer, auth.permissions.has('customers.credit.view'));
  }

  async create({ auth, input, requestId, ip }) {
    let customer;
    try {
      customer = await this.repo.create(this.#ctx(auth), input);
    } catch (err) {
      if (err && err.code === '23505') throw conflict('Customer code collision — retry');
      throw err;
    }
    await recordAudit({
      organizationId: auth.organizationId, userId: auth.userId,
      action: 'customer.created', entityType: 'customer', entityId: customer.id,
      requestId, ip, after: { code: customer.code, name: customer.name },
    });
    return customer;
  }

  async update({ auth, customerId, patch, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const before = await this.repo.findById(ctx, customerId);
    if (!before) throw notFound('Customer not found');
    const columnMap = {
      name: 'name', customerType: 'customer_type', phone: 'phone', email: 'email',
      address: 'address', priceKind: 'price_kind', creditLimit: 'credit_limit',
      creditDays: 'credit_days', notes: 'notes',
    };
    const dbPatch = {};
    for (const [field, column] of Object.entries(columnMap)) {
      if (field in patch) dbPatch[column] = patch[field];
    }
    const updated = await this.repo.update(ctx, customerId, dbPatch);
    await recordAudit({
      organizationId: auth.organizationId, userId: auth.userId,
      action: 'customer.updated', entityType: 'customer', entityId: customerId,
      requestId, ip,
      before: { name: before.name, creditLimit: before.credit_limit },
      after: { name: updated.name, creditLimit: updated.credit_limit },
    });
    return updated;
  }
}

export function buildCustomerRouter() {
  const service = new CustomerService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('customers.read'),
    validate('query', customerQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.list({
          auth: req.auth, search: req.query.search,
          page: req.query.page, pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/:id',
    requirePermission('customers.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        const customer = await service.get({ auth: req.auth, customerId: req.params.id });
        res.json({ data: customer });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/',
    requirePermission('customers.manage'),
    validate('body', createCustomerSchema),
    async (req, res, next) => {
      try {
        const customer = await service.create({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: customer });
      } catch (err) { next(err); }
    },
  );

  router.patch(
    '/:id',
    requirePermission('customers.manage'),
    validate('params', idParamSchema),
    validate('body', updateCustomerSchema),
    async (req, res, next) => {
      try {
        const customer = await service.update({
          auth: req.auth, customerId: req.params.id, patch: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: customer });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { CustomerRepository, CustomerService };
