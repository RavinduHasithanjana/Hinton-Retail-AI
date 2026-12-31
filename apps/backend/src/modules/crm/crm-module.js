/**
 * Phase 4 — Promotions & CRM module.
 *
 * Promotions: percentage/fixed/bulk/bundle/package deals over a product scope
 * with margin-floor protection and date windows.
 * CRM: contractor leads with follow-up pipeline + per-customer follow-up log
 * + inactive-customer detection.
 */
import { Router } from 'express';
import {
  createFollowupSchema,
  createLeadSchema,
  createPromotionSchema,
  followupQuerySchema,
  idParamSchema,
  inactiveCustomersQuerySchema,
  leadQuerySchema,
  promotionQuerySchema,
  updateLeadSchema,
  updatePromotionSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';

class PromotionService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async list({ auth, status, search, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE p.organization_id = $1`;
    if (status) { params.push(status); where += ` AND p.status = $${params.length}`; }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND lower(p.name) LIKE $${params.length}`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT p.*, COALESCE(pp.product_ids, '{}') AS product_ids,
              COALESCE(pr.product_names, '{}') AS product_names,
              COALESCE(anchor.name, NULL) AS anchor_product_name,
              COUNT(*) OVER() AS _total
         FROM promotions p
         LEFT JOIN (
           SELECT promotion_id, array_agg(product_id ORDER BY product_id) AS product_ids
             FROM promotion_products GROUP BY promotion_id
         ) pp ON pp.promotion_id = p.id
         LEFT JOIN (
           SELECT pp.promotion_id, array_agg(pr.name ORDER BY pr.name) AS product_names
             FROM promotion_products pp JOIN products pr ON pr.id = pp.product_id
            GROUP BY pp.promotion_id
         ) pr ON pr.promotion_id = p.id
         LEFT JOIN LATERAL (
           SELECT prod.name FROM promotion_products pp2
             JOIN products prod ON prod.id = pp2.product_id
            WHERE pp2.promotion_id = p.id AND pp2.is_anchor LIMIT 1
         ) anchor ON true
        ${where}
        ORDER BY (p.status = 'active') DESC, p.starts_on DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const total = rows.length > 0 ? Number(rows[0]._total) : 0;
    for (const r of rows) delete r._total;

    // Lazily auto-end promotions past their end date.
    const staleIds = rows.filter((r) => r.status === 'active' && r.ends_on && r.ends_on < new Date().toISOString().slice(0, 10)).map((r) => r.id);
    if (staleIds.length > 0) {
      await query(
        ctx,
        `UPDATE promotions SET status = 'ended', updated_at = now()
          WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND status = 'active'`,
        [ctx.organizationId, staleIds],
      );
      for (const r of rows) if (staleIds.includes(r.id)) r.status = 'ended';
    }
    return {
      rows,
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    };
  }

  async create({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const promo = await tx(ctx, async (client) => {
      const prodRes = await client.query(
        `SELECT id FROM products WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND is_active`,
        [ctx.organizationId, input.productIds],
      );
      if (prodRes.rows.length !== new Set(input.productIds).size) {
        throw notFound('One or more promotion products do not exist');
      }
      if (input.anchorProductId && !input.productIds.includes(input.anchorProductId)) {
        throw conflict('Anchor product must be part of the promotion');
      }

      let created;
      try {
        const { rows } = await client.query(
          `INSERT INTO promotions
             (organization_id, name, promo_type, value, min_qty, bundle_price, starts_on,
              ends_on, customer_scope, margin_floor_pct, notes, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7, CURRENT_DATE),$8,$9,$10,$11,$12)
           RETURNING *`,
          [
            ctx.organizationId, input.name, input.promoType, input.value, input.minQty,
            input.bundlePrice ?? null, input.startsOn ?? null, input.endsOn ?? null,
            input.customerScope, String(input.marginFloorPct), input.notes ?? null, ctx.userId,
          ],
        );
        created = rows[0];
      } catch (err) {
        if (err && err.code === '23505') throw conflict(`Promotion "${input.name}" already exists`);
        throw err;
      }

      for (const pid of input.productIds) {
        await client.query(
          `INSERT INTO promotion_products (organization_id, promotion_id, product_id, is_anchor)
           VALUES ($1,$2,$3,$4)`,
          [ctx.organizationId, created.id, pid, pid === input.anchorProductId],
        );
      }
      return created;
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'promotion.created', entityType: 'promotion', entityId: promo.id,
      requestId, ip, after: { name: promo.name, type: promo.promo_type },
    });
    return promo;
  }

  async update({ auth, promoId, patch, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const sets = [];
    const params = [ctx.organizationId, promoId];
    if ('status' in patch) { params.push(patch.status); sets.push(`status = $${params.length}`); }
    if ('endsOn' in patch) { params.push(patch.endsOn); sets.push(`ends_on = $${params.length}`); }
    if ('notes' in patch) { params.push(patch.notes); sets.push(`notes = $${params.length}`); }
    const { rows } = await query(
      ctx,
      `UPDATE promotions SET ${sets.join(', ')}, updated_at = now()
        WHERE organization_id = $1 AND id = $2
       RETURNING *`,
      params,
    );
    if (!rows[0]) throw notFound('Promotion not found');
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'promotion.updated', entityType: 'promotion', entityId: promoId,
      requestId, ip, after: patch,
    });
    return rows[0];
  }
}

class CrmService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async listLeads({ auth, status, search, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE l.organization_id = $1`;
    if (status) { params.push(status); where += ` AND l.status = $${params.length}`; }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(l.name) LIKE $${params.length} OR l.phone LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT l.*, u.full_name AS assigned_to_name, c.name AS converted_customer_name
         FROM crm_leads l
         LEFT JOIN users u ON u.id = l.assigned_to
         LEFT JOIN customers c ON c.id = l.converted_customer_id
        ${where}
        ORDER BY (l.status = 'converted') ASC,
                 (l.next_followup_at IS NULL) ASC, l.next_followup_at ASC, l.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const countRes = await query(
      ctx,
      `SELECT count(*)::int AS total FROM crm_leads l ${where}`,
      params.slice(0, params.length - 2),
    );
    return {
      rows,
      pagination: {
        page, pageSize, total: countRes.rows[0].total,
        totalPages: Math.max(1, Math.ceil(countRes.rows[0].total / pageSize)),
      },
    };
  }

  async createLead({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    let lead;
    try {
      const { rows } = await query(
        ctx,
        `INSERT INTO crm_leads (organization_id, name, phone, email, source, interest,
                                 next_followup_at, notes, assigned_to)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING *`,
        [
          ctx.organizationId, input.name, input.phone, input.email ?? null, input.source,
          input.interest ?? null, input.nextFollowupAt ?? null, input.notes ?? null, ctx.userId,
        ],
      );
      lead = rows[0];
    } catch (err) {
      if (err && err.code === '23505') throw conflict('A lead with this phone already exists');
      throw err;
    }
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'crm.lead_created', entityType: 'crm_lead', entityId: lead.id,
      requestId, ip, after: { name: lead.name, phone: lead.phone },
    });
    return lead;
  }

  async updateLead({ auth, leadId, patch, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const sets = [];
    const params = [ctx.organizationId, leadId];
    const columnMap = {
      status: 'status', interest: 'interest', nextFollowupAt: 'next_followup_at',
      assignedTo: 'assigned_to', notes: 'notes',
    };
    for (const [field, column] of Object.entries(columnMap)) {
      if (field in patch) {
        params.push(patch[field]);
        sets.push(`${column} = $${params.length}`);
      }
    }
    const { rows } = await query(
      ctx,
      `UPDATE crm_leads SET ${sets.join(', ')}, updated_at = now()
        WHERE organization_id = $1 AND id = $2
       RETURNING *`,
      params,
    );
    if (!rows[0]) throw notFound('Lead not found');
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'crm.lead_updated', entityType: 'crm_lead', entityId: leadId,
      requestId, ip, after: patch,
    });
    return rows[0];
  }

  async listFollowups({ auth, customerId, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE f.organization_id = $1`;
    if (customerId) { params.push(customerId); where += ` AND f.customer_id = $${params.length}`; }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT f.*, c.name AS customer_name, c.code AS customer_code, u.full_name AS done_by_name
         FROM customer_followups f
         JOIN customers c ON c.id = f.customer_id
         LEFT JOIN users u ON u.id = f.done_by
        ${where}
        ORDER BY f.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const countRes = await query(
      ctx,
      `SELECT count(*)::int AS total FROM customer_followups f ${where}`,
      params.slice(0, params.length - 2),
    );
    return {
      rows,
      pagination: {
        page, pageSize, total: countRes.rows[0].total,
        totalPages: Math.max(1, Math.ceil(countRes.rows[0].total / pageSize)),
      },
    };
  }

  async createFollowup({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const custRes = await query(
      ctx,
      `SELECT id FROM customers WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, input.customerId],
    );
    if (!custRes.rows[0]) throw notFound('Customer not found');
    const { rows } = await query(
      ctx,
      `INSERT INTO customer_followups (organization_id, customer_id, channel, summary,
                                       next_followup_at, done_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING *`,
      [
        ctx.organizationId, input.customerId, input.channel, input.summary,
        input.nextFollowupAt ?? null, ctx.userId,
      ],
    );
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'crm.followup_added', entityType: 'customer_followup', entityId: rows[0].id,
      requestId, ip, after: { customerId: input.customerId, channel: input.channel },
    });
    return rows[0];
  }

  /** Customers with no purchases in the last N days (default 60) — win-back targets. */
  async inactiveCustomers({ auth, days }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT c.id, c.code, c.name, c.phone, c.customer_type, c.price_kind,
              MAX(si.created_at) AS last_purchase_at,
              COALESCE(SUM(si.total), 0)::numeric(15,2) AS lifetime_value
         FROM customers c
         LEFT JOIN sales_invoices si
                ON si.customer_id = c.id AND si.status = 'completed'
        WHERE c.organization_id = $1
          AND c.is_active
          AND c.customer_type <> 'walk_in'
        GROUP BY c.id
       HAVING COALESCE(MAX(si.created_at), to_timestamp(0)) < now() - ($2::int * interval '1 day')
        ORDER BY last_purchase_at ASC NULLS FIRST
        LIMIT 100`,
      [ctx.organizationId, days],
    );
    return rows;
  }
}

export function buildPromotionsRouter() {
  const service = new PromotionService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('promotions.read'),
    validate('query', promotionQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.list({
          auth: req.auth,
          status: req.query.status,
          search: req.query.search,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/',
    requirePermission('promotions.manage'),
    validate('body', createPromotionSchema),
    async (req, res, next) => {
      try {
        const promo = await service.create({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: promo });
      } catch (err) { next(err); }
    },
  );
  router.patch(
    '/:id',
    requirePermission('promotions.manage'),
    validate('params', idParamSchema),
    validate('body', updatePromotionSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.update({
            auth: req.auth, promoId: req.params.id, patch: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  return router;
}

export function buildCrmRouter() {
  const service = new CrmService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/leads',
    requirePermission('crm.read'),
    validate('query', leadQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listLeads({
          auth: req.auth,
          status: req.query.status,
          search: req.query.search,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/leads',
    requirePermission('crm.manage'),
    validate('body', createLeadSchema),
    async (req, res, next) => {
      try {
        res.status(201).json({
          data: await service.createLead({
            auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.patch(
    '/leads/:id',
    requirePermission('crm.manage'),
    validate('params', idParamSchema),
    validate('body', updateLeadSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.updateLead({
            auth: req.auth, leadId: req.params.id, patch: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/followups',
    requirePermission('crm.read'),
    validate('query', followupQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listFollowups({
          auth: req.auth,
          customerId: req.query.customerId,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/followups',
    requirePermission('crm.manage'),
    validate('body', createFollowupSchema),
    async (req, res, next) => {
      try {
        res.status(201).json({
          data: await service.createFollowup({
            auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/inactive-customers',
    requirePermission('crm.read'),
    validate('query', inactiveCustomersQuerySchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.inactiveCustomers({ auth: req.auth, days: req.query.days }),
        });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { PromotionService, CrmService };
