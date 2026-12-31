/**
 * Suppliers module — profiles, payment terms (credit period), and the
 * outstanding balance derived from unpaid supplier invoices.
 */
import { Router } from 'express';
import {
  createSupplierSchema,
  idParamSchema,
  supplierQuerySchema,
  updateSupplierSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';

class SupplierRepository {
  async list(ctx, { search, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE s.organization_id = $1 AND s.is_active`;
    if (search) {
      const like = `%${search.toLowerCase()}%`;
      params.push(like);
      where += ` AND (lower(s.name) LIKE $2 OR s.phone LIKE $2 OR lower(s.code) LIKE $2)`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT s.id, s.code, s.name, s.phone, s.email, s.address, s.payment_terms,
              s.credit_days, s.credit_limit, s.notes,
              COALESCE(due.outstanding, 0) AS outstanding,
              COALESCE(due.invoice_count, 0)::int AS open_invoices,
              COALESCE(due.overdue_amount, 0) AS overdue_amount,
              COUNT(*) OVER() AS _total
         FROM suppliers s
         LEFT JOIN (
           SELECT supplier_id,
                  SUM(due_amount) AS outstanding,
                  COUNT(*) AS invoice_count,
                  SUM(CASE WHEN CURRENT_DATE > due_date THEN due_amount ELSE 0 END) AS overdue_amount
             FROM purchase_invoices
            WHERE organization_id = $1 AND status IN ('unpaid', 'partial')
            GROUP BY supplier_id
         ) due ON due.supplier_id = s.id
        ${where}
        ORDER BY s.name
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
      `SELECT s.*, COALESCE(
                (SELECT SUM(due_amount) FROM purchase_invoices
                  WHERE supplier_id = s.id AND status IN ('unpaid','partial')), 0
              ) AS outstanding
         FROM suppliers s
        WHERE s.organization_id = $1 AND s.id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  async nextCode(client, organizationId) {
    const { rows } = await client.query(
      `INSERT INTO document_sequences (organization_id, branch_id, kind, next_val)
       SELECT $1, b.id, 'supplier', 2
         FROM branches b
        WHERE b.organization_id = $1
        ORDER BY b.code
        LIMIT 1
       ON CONFLICT (organization_id, branch_id, kind)
         DO UPDATE SET next_val = document_sequences.next_val + 1
       RETURNING next_val - 1 AS current_val`,
      [organizationId],
    );
    const val = Number(rows[0].current_val);
    return `SUP-${String(val).padStart(4, '0')}`;
  }

  async create(ctx, input) {
    return tx(ctx, async (client) => {
      const code = await this.nextCode(client, ctx.organizationId);
      const { rows } = await client.query(
        `INSERT INTO suppliers
           (organization_id, code, name, phone, email, address, payment_terms,
            credit_days, credit_limit, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING *`,
        [ctx.organizationId, code, input.name, input.phone ?? null, input.email ?? null,
          input.address ?? null, input.paymentTerms ?? null,
          input.creditDays, input.creditLimit, input.notes ?? null],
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
      `UPDATE suppliers SET ${sets}, updated_at = now()
        WHERE organization_id = $1 AND id = $2
        RETURNING *`,
      [ctx.organizationId, id, ...fields.map((f) => patch[f])],
    );
    return rows[0] ?? null;
  }

  async findSupplierForUpdate(client, organizationId, supplierId) {
    const { rows } = await client.query(
      `SELECT id, code, name, credit_days, credit_limit, is_active
         FROM suppliers
        WHERE organization_id = $1 AND id = $2`,
      [organizationId, supplierId],
    );
    return rows[0] ?? null;
  }
}

class SupplierService {
  constructor({ repository = new SupplierRepository() } = {}) {
    this.repo = repository;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async list({ auth, search, page, pageSize }) {
    return this.repo.list(this.#ctx(auth), { search, page, pageSize });
  }

  async get({ auth, supplierId }) {
    const supplier = await this.repo.findById(this.#ctx(auth), supplierId);
    if (!supplier) throw notFound('Supplier not found');
    return supplier;
  }

  async create({ auth, input, requestId, ip }) {
    const supplier = await this.repo.create(this.#ctx(auth), input);
    await recordAudit({
      organizationId: auth.organizationId, userId: auth.userId,
      action: 'supplier.created', entityType: 'supplier', entityId: supplier.id,
      requestId, ip,
      after: { code: supplier.code, name: supplier.name, creditDays: supplier.credit_days },
    });
    return supplier;
  }

  async update({ auth, supplierId, patch, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const before = await this.repo.findById(ctx, supplierId);
    if (!before) throw notFound('Supplier not found');
    const columnMap = {
      name: 'name', phone: 'phone', email: 'email', address: 'address',
      paymentTerms: 'payment_terms', creditDays: 'credit_days',
      creditLimit: 'credit_limit', notes: 'notes', isActive: 'is_active',
    };
    const dbPatch = {};
    for (const [field, column] of Object.entries(columnMap)) {
      if (field in patch) dbPatch[column] = patch[field];
    }
    const updated = await this.repo.update(ctx, supplierId, dbPatch);
    await recordAudit({
      organizationId: auth.organizationId, userId: auth.userId,
      action: 'supplier.updated', entityType: 'supplier', entityId: supplierId,
      requestId, ip,
      before: { name: before.name, creditDays: before.credit_days },
      after: { name: updated.name, creditDays: updated.credit_days },
    });
    return updated;
  }
}

export function buildSupplierRouter() {
  const service = new SupplierService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('suppliers.read'),
    validate('query', supplierQuerySchema),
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
    requirePermission('suppliers.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.get({ auth: req.auth, supplierId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/',
    requirePermission('suppliers.manage'),
    validate('body', createSupplierSchema),
    async (req, res, next) => {
      try {
        const supplier = await service.create({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: supplier });
      } catch (err) { next(err); }
    },
  );

  router.patch(
    '/:id',
    requirePermission('suppliers.manage'),
    validate('params', idParamSchema),
    validate('body', updateSupplierSchema),
    async (req, res, next) => {
      try {
        const supplier = await service.update({
          auth: req.auth, supplierId: req.params.id, patch: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: supplier });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { SupplierRepository, SupplierService };
