/**
 * Phase 4 — Quotations module (spec §15).
 *
 * Lifecycle: draft → sent → accepted | rejected | expired → converted (POS invoice).
 * Every state change snapshots the full quote into immutable quotation_revisions.
 * Conversion validates stock & prices live and posts a real sale through
 * SalesService (stock movements + GL included).
 */
import { Router } from 'express';
import {
  createQuotationSchema,
  idParamSchema,
  quoteDecisionSchema,
  quotationQuerySchema,
  reviseQuotationSchema,
} from '@hinton/validation';
import {
  addMoney,
  applyPercent,
  multiplyQtyPrice,
  subtractMoney,
} from '@hinton/shared-utils';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import { nextOrgDocumentNo, colomboToday } from '../accounting/journal-poster.js';

class QuotationService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async #snapshot(client, { organizationId, quotation, items, action, userId }) {
    await client.query(
      `INSERT INTO quotation_revisions (organization_id, quotation_id, revision, snapshot, action, performed_by)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6)`,
      [
        organizationId,
        quotation.id,
        quotation.revision,
        JSON.stringify({ quotation, items, action }),
        action,
        userId,
      ],
    );
  }

  async #computeAndWrite({ ctx, input, branchId, existingQuoteId = null, revision = 1 }) {
    return tx(ctx, async (client) => {
      // Products & tier prices (never trust client prices).
      const productIds = [...new Set(input.items.map((i) => i.productId))];
      const priceColumn = `${input.priceKind}_price`;
      const prodRes = await client.query(
        `SELECT p.id, p.sku, p.name, p.is_active, p.retail_price, p.wholesale_price,
                p.contractor_price, p.min_sell_price, p.tax_rate,
                COALESCE(u.abbreviation, 'pc') AS unit_abbr
           FROM products p
           LEFT JOIN units u ON u.id = p.unit_id
          WHERE p.organization_id = $1 AND p.id = ANY($2::uuid[])`,
        [ctx.organizationId, productIds],
      );
      const productById = new Map(prodRes.rows.map((p) => [p.id, p]));
      if (productById.size !== productIds.length) {
        throw notFound('One or more products do not exist');
      }

      let customerName = input.customerName ?? null;
      let customerId = input.customerId ?? null;
      if (customerId) {
        const cRes = await client.query(
          `SELECT id, name FROM customers WHERE organization_id = $1 AND id = $2 AND is_active`,
          [ctx.organizationId, customerId],
        );
        if (!cRes.rows[0]) throw notFound('Customer not found');
        customerName = cRes.rows[0].name;
      }

      const lines = [];
      let subtotal = '0.00';
      let itemDiscountTotal = '0.00';
      let taxTotal = '0.00';
      for (const item of input.items) {
        const p = productById.get(item.productId);
        if (!p.is_active) throw conflict(`Product ${p.name} is inactive`);
        const unitPrice = String(p[priceColumn]);
        const gross = multiplyQtyPrice(item.qty, unitPrice);
        const discount = applyPercent(gross, String(item.discountPct ?? 0));
        const net = subtractMoney(gross, discount);
        const tax = Number(p.tax_rate) > 0 ? applyPercent(net, String(p.tax_rate)) : '0.00';
        const lineTotal = addMoney(net, tax);
        const isAlternative = item.isAlternative ?? false;
        // Alternative lines are OPTIONS the customer may swap in — they are
        // listed but never counted in the quote total, which reflects the
        // primary configuration only (and therefore matches the converted
        // invoice exactly).
        if (!isAlternative) {
          subtotal = addMoney(subtotal, gross);
          itemDiscountTotal = addMoney(itemDiscountTotal, discount);
          taxTotal = addMoney(taxTotal, tax);
        }
        lines.push({
          productId: p.id,
          productName: p.name,
          sku: p.sku,
          unitAbbr: p.unit_abbr,
          unitPrice,
          qty: item.qty,
          discountPct: String(item.discountPct ?? 0),
          taxRate: String(p.tax_rate),
          lineTotal,
          isAlternative,
          note: item.note ?? null,
          minSellPrice: p.min_sell_price,
        });
      }
      if (!lines.some((l) => !l.isAlternative)) {
        throw conflict('A quotation needs at least one primary (non-alternative) line');
      }
      const total = addMoney(subtractMoney(subtotal, itemDiscountTotal), taxTotal);
      const grandTotal = addMoney(total, input.deliveryCharge);

      const validUntil = new Date(`${colomboToday()}T00:00:00Z`);
      validUntil.setUTCDate(validUntil.getUTCDate() + (input.validDays ?? 14));
      const validUntilStr = validUntil.toISOString().slice(0, 10);

      let quotation;
      if (existingQuoteId) {
        // Revision: rewrite items & totals on the quote row, bump revision.
        const upd = await client.query(
          `UPDATE quotations
              SET customer_id = $2, customer_name = $3, price_kind = $4, valid_until = $5,
                  revision = $6, subtotal = $7, item_discount_total = $8, tax_total = $9,
                  delivery_charge = $10, total = $11, notes = COALESCE($12, notes),
                  status = 'draft', updated_at = now()
            WHERE id = $1
           RETURNING *`,
          [
            existingQuoteId, customerId, customerName, input.priceKind, validUntilStr,
            revision, subtotal, itemDiscountTotal, taxTotal, input.deliveryCharge,
            grandTotal, input.notes ?? null,
          ],
        );
        quotation = upd.rows[0];
        await client.query(`DELETE FROM quotation_items WHERE quotation_id = $1`, [existingQuoteId]);
      } else {
        const quoteNo = await nextOrgDocumentNo(client, ctx.organizationId, 'quote', 'QUO-');
        const ins = await client.query(
          `INSERT INTO quotations
             (organization_id, branch_id, quote_no, customer_id, customer_name, status,
              price_kind, valid_until, revision, subtotal, item_discount_total, tax_total,
              delivery_charge, total, notes, created_by)
           VALUES ($1,$2,$3,$4,$5,'draft',$6,$7,1,$8,$9,$10,$11,$12,$13,$14)
           RETURNING *`,
          [
            ctx.organizationId, branchId, quoteNo, customerId, customerName,
            input.priceKind, validUntilStr, subtotal, itemDiscountTotal, taxTotal,
            input.deliveryCharge, grandTotal, input.notes ?? null, ctx.userId,
          ],
        );
        quotation = ins.rows[0];
      }

      for (const line of lines) {
        await client.query(
          `INSERT INTO quotation_items
             (organization_id, quotation_id, product_id, product_name, sku, unit, qty,
              unit_price, discount_pct, tax_rate, line_total, is_alternative, note)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            ctx.organizationId, quotation.id, line.productId, line.productName,
            line.sku, line.unitAbbr, line.qty, line.unitPrice, line.discountPct,
            line.taxRate, line.lineTotal, line.isAlternative, line.note,
          ],
        );
      }

      await this.#snapshot(client, {
        organizationId: ctx.organizationId,
        quotation,
        items: lines,
        action: existingQuoteId ? 'revised' : 'created',
        userId: ctx.userId,
      });
      return { quotation, items: lines };
    });
  }

  async list({ auth, status, customerId, search, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE q.organization_id = $1`;
    if (status) { params.push(status); where += ` AND q.status = $${params.length}`; }
    if (customerId) { params.push(customerId); where += ` AND q.customer_id = $${params.length}`; }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(q.quote_no) LIKE $${params.length} OR lower(COALESCE(q.customer_name, '')) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT q.*, COALESCE(i.item_count, 0)::int AS item_count,
              COUNT(*) OVER() AS _total
         FROM quotations q
         LEFT JOIN (SELECT quotation_id, COUNT(*) AS item_count FROM quotation_items GROUP BY quotation_id) i
                ON i.quotation_id = q.id
        ${where}
        ORDER BY q.created_at DESC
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

  async get({ auth, quoteId }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT * FROM quotations WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, quoteId],
    );
    if (!rows[0]) throw notFound('Quotation not found');
    const items = await query(
      ctx,
      `SELECT * FROM quotation_items WHERE quotation_id = $1 ORDER BY is_alternative ASC, product_name`,
      [quoteId],
    );
    const revisions = await query(
      ctx,
      `SELECT id, revision, action, performed_by, created_at
         FROM quotation_revisions WHERE quotation_id = $1 ORDER BY revision DESC`,
      [quoteId],
    );
    return { ...rows[0], items: items.rows, revisions: revisions.rows };
  }

  async create({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await this.#computeAndWrite({ ctx, input, branchId: input.branchId });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'quotation.created', entityType: 'quotation', entityId: result.quotation.id,
      requestId, ip, after: { quoteNo: result.quotation.quote_no, total: result.quotation.total },
    });
    return this.get({ auth, quoteId: result.quotation.id });
  }

  async revise({ auth, quoteId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const existing = await query(
      ctx,
      // valid_until::text keeps the stored calendar date as YYYY-MM-DD —
      // pg would otherwise parse DATE into a local-midnight JS Date, whose
      // toISOString() shifts a day depending on the client's timezone.
      `SELECT *, valid_until::text AS valid_until_str
         FROM quotations WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, quoteId],
    );
    const q = existing.rows[0];
    if (!q) throw notFound('Quotation not found');
    if (!['draft', 'sent', 'rejected', 'expired'].includes(q.status)) {
      throw conflict(`Cannot revise a quotation in state "${q.status}"`);
    }
    // Preserve customer, tier, delivery charge, notes and the original expiry
    // window when the client omits them (only `items` is mandatory on revise).
    const validUntilStr = q.valid_until_str || colomboToday();
    const remainingValidDays = Math.max(
      1,
      Math.ceil((new Date(`${validUntilStr}T00:00:00Z`) - new Date(`${colomboToday()}T00:00:00Z`)) / 86_400_000),
    );
    const merged = {
      customerId: q.customer_id,
      customerName: q.customer_name ?? undefined,
      priceKind: q.price_kind,
      deliveryCharge: String(q.delivery_charge),
      validDays: remainingValidDays,
      notes: q.notes ?? undefined,
      ...input,
    };
    const result = await this.#computeAndWrite({
      ctx,
      input: merged,
      branchId: q.branch_id,
      existingQuoteId: quoteId,
      revision: q.revision + 1,
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'quotation.revised', entityType: 'quotation', entityId: quoteId,
      requestId, ip, after: { revision: result.quotation.revision },
    });
    return this.get({ auth, quoteId });
  }

  async #transition({ auth, quoteId, targetStatus, action, extra = {}, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM quotations WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, quoteId],
      );
      const q = rows[0];
      if (!q) throw notFound('Quotation not found');

      const allowed = {
        sent: ['draft'],
        accepted: ['sent'],
        rejected: ['sent'],
        expired: ['sent'],
      }[targetStatus];
      if (!allowed.includes(q.status)) {
        throw conflict(`Cannot move quotation from "${q.status}" to "${targetStatus}"`);
      }

      const upd = await client.query(
        `UPDATE quotations
            SET status = $2, updated_at = now()
              ${targetStatus === 'accepted' ? ', accepted_by = $3, accepted_at = now()' : ''}
              ${targetStatus === 'rejected' ? ', rejected_reason = $3' : ''}
          WHERE id = $1
         RETURNING *`,
        targetStatus === 'accepted' || targetStatus === 'rejected'
          ? [quoteId, targetStatus, extra.reason ?? ctx.userId]
          : [quoteId, targetStatus],
      );
      const items = await client.query(
        `SELECT * FROM quotation_items WHERE quotation_id = $1`,
        [quoteId],
      );
      await this.#snapshot(client, {
        organizationId: ctx.organizationId,
        quotation: upd.rows[0],
        items: items.rows,
        action,
        userId: ctx.userId,
      });
      return upd.rows[0];
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: `quotation.${action}`, entityType: 'quotation', entityId: quoteId,
      requestId, ip, after: { status: targetStatus, quoteNo: result.quote_no },
    });
    return result;
  }

  async send({ auth, quoteId, requestId, ip }) {
    return this.#transition({ auth, quoteId, targetStatus: 'sent', action: 'sent', requestId, ip });
  }

  async accept({ auth, quoteId, requestId, ip }) {
    return this.#transition({ auth, quoteId, targetStatus: 'accepted', action: 'accepted', requestId, ip });
  }

  async reject({ auth, quoteId, input, requestId, ip }) {
    return this.#transition({
      auth, quoteId, targetStatus: 'rejected', action: 'rejected',
      extra: { reason: input.reason ?? null }, requestId, ip,
    });
  }

  async expireStale({ auth }) {
    // Mark sent quotes past their valid_until as expired (called by list/get lazily).
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `UPDATE quotations
          SET status = 'expired', updated_at = now()
        WHERE organization_id = $1 AND status = 'sent' AND valid_until < CURRENT_DATE
       RETURNING id`,
      [ctx.organizationId],
    );
    return { expired: rows.length };
  }

  /** Converts an accepted (or sent) quote into a real POS sale via SalesService. */
  async convert({ auth, quoteId, requestId, ip, salesService }) {
    const ctx = this.#ctx(auth);
    const { SalesService } = await import('../sales/sales-service.js');
    const svc = salesService ?? new SalesService();

    const result = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM quotations WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, quoteId],
      );
      const q = rows[0];
      if (!q) throw notFound('Quotation not found');
      if (!['accepted', 'sent'].includes(q.status)) {
        throw conflict(`Only accepted or sent quotations can be converted (current: ${q.status})`);
      }
      if (q.converted_invoice_id) throw conflict('Quotation is already converted');

      const items = await client.query(
        `SELECT * FROM quotation_items WHERE quotation_id = $1 AND NOT is_alternative`,
        [quoteId],
      );
      if (items.rows.length === 0) throw conflict('Quotation has no non-alternative items to convert');

      return { q, items: items.rows };
    });

    const saleInput = {
      branchId: result.q.branch_id,
      customerId: result.q.customer_id ?? null,
      items: result.items.map((i) => ({
        productId: i.product_id,
        qty: String(i.qty),
        discountPct: Number(i.discount_pct),
      })),
      invoiceDiscount: '0.00',
      deliveryCharge: String(result.q.delivery_charge ?? 0),
    };

    let sale;
    try {
      // Cash sale for the exact quote total.
      sale = await svc.createSale({
        auth,
        input: {
          ...saleInput,
          payments: [{ method: 'cash', amount: String(result.q.total) }],
        },
        idempotencyKey: `quote-convert:${result.q.id}`,
        requestId,
        ip,
      });
    } catch (err) {
      // Quotes for credit customers may legitimately convert to credit:
      // retry the exact quote total as a credit sale when a customer exists.
      if (err?.code !== 'PAYMENT_MISMATCH' || !result.q.customer_id) throw err;
      sale = await svc.createSale({
        auth,
        input: {
          ...saleInput,
          payments: [{ method: 'credit', amount: String(result.q.total) }],
        },
        idempotencyKey: `quote-convert:${result.q.id}`,
        requestId,
        ip,
      });
    }

    const invoice = sale.data;
    await tx(ctx, async (client) => {
      const upd = await client.query(
        `UPDATE quotations
            SET status = 'converted', converted_invoice_id = $2, converted_at = now(), updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [quoteId, invoice.id],
      );
      const items = await client.query(
        `SELECT * FROM quotation_items WHERE quotation_id = $1`,
        [quoteId],
      );
      await this.#snapshot(client, {
        organizationId: ctx.organizationId,
        quotation: upd.rows[0],
        items: items.rows,
        action: 'converted',
        userId: ctx.userId,
      });
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'quotation.converted', entityType: 'quotation', entityId: quoteId,
      requestId, ip,
      after: { quoteNo: result.q.quote_no, invoiceNo: invoice.invoice_no },
    });
    return { quotation: await this.get({ auth, quoteId }), invoice };
  }
}

export function buildQuotationsRouter() {
  const service = new QuotationService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('quotations.read'),
    validate('query', quotationQuerySchema),
    async (req, res, next) => {
      try {
        // Lazily expire stale quotes so the board is always truthful.
        await service.expireStale({ auth: req.auth });
        const { rows, pagination } = await service.list({
          auth: req.auth,
          status: req.query.status,
          customerId: req.query.customerId,
          search: req.query.search,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/:id',
    requirePermission('quotations.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.get({ auth: req.auth, quoteId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/',
    requirePermission('quotations.write'),
    validate('body', createQuotationSchema),
    async (req, res, next) => {
      try {
        const quote = await service.create({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: quote });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/:id/revise',
    requirePermission('quotations.write'),
    validate('params', idParamSchema),
    validate('body', reviseQuotationSchema),
    async (req, res, next) => {
      try {
        const quote = await service.revise({
          auth: req.auth, quoteId: req.params.id, input: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: quote });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/:id/send',
    requirePermission('quotations.write'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.send({ auth: req.auth, quoteId: req.params.id, requestId: req.requestId, ip: req.ip }),
        });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/:id/accept',
    requirePermission('quotations.approve'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.accept({ auth: req.auth, quoteId: req.params.id, requestId: req.requestId, ip: req.ip }),
        });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/:id/reject',
    requirePermission('quotations.approve'),
    validate('params', idParamSchema),
    validate('body', quoteDecisionSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.reject({
            auth: req.auth, quoteId: req.params.id, input: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/:id/convert',
    requirePermission('sales.write'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        const result = await service.convert({
          auth: req.auth, quoteId: req.params.id, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: result });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { QuotationService };
