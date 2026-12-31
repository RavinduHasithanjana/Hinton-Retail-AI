/**
 * Phase 4 — Deliveries module (spec §13).
 *
 * pending → scheduled (vehicle+driver+date) → loading → dispatched →
 * delivered (partial allowed, cumulative delivered_qty tracked) | failed | cancelled.
 *
 * Dispatch reserves stock (qty_reserved += remaining); each successful delivery
 * converts the delivered portion into a real 'sale' stock movement (qty on hand
 * decremented, reservation released) so shop-floor stock stays truthful for
 * lorry loads of sand/bricks/cement.
 */
import { Router } from 'express';
import {
  createDeliverySchema,
  createDriverSchema,
  createVehicleSchema,
  deliveryQuerySchema,
  failDeliverySchema,
  idParamSchema,
  partialDeliverSchema,
  scheduleDeliverySchema,
} from '@hinton/validation';
import { sub4 } from '../../utils/decimal4.js';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import { nextOrgDocumentNo } from '../accounting/journal-poster.js';

class DeliveryService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  // ---------- reference data: vehicles & drivers ----------
  async listVehicles({ auth }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT * FROM vehicles WHERE organization_id = $1 ORDER BY is_active DESC, reg_no`,
      [ctx.organizationId],
    );
    return rows;
  }

  async createVehicle({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    let vehicle;
    try {
      const { rows } = await query(
        ctx,
        `INSERT INTO vehicles (organization_id, reg_no, model, capacity, notes)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [ctx.organizationId, input.regNo.toUpperCase(), input.model ?? null,
          input.capacity ?? null, input.notes ?? null],
      );
      vehicle = rows[0];
    } catch (err) {
      if (err && err.code === '23505') throw conflict(`Vehicle ${input.regNo} already exists`);
      throw err;
    }
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'delivery.vehicle_created', entityType: 'vehicle', entityId: vehicle.id,
      requestId, ip, after: { regNo: vehicle.reg_no },
    });
    return vehicle;
  }

  async listDrivers({ auth }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT * FROM drivers WHERE organization_id = $1 ORDER BY is_active DESC, name`,
      [ctx.organizationId],
    );
    return rows;
  }

  async createDriver({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    let driver;
    try {
      const { rows } = await query(
        ctx,
        `INSERT INTO drivers (organization_id, name, phone, license_no, notes)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [ctx.organizationId, input.name, input.phone, input.licenseNo ?? null, input.notes ?? null],
      );
      driver = rows[0];
    } catch (err) {
      if (err && err.code === '23505') throw conflict('A driver with this phone already exists');
      throw err;
    }
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'delivery.driver_created', entityType: 'driver', entityId: driver.id,
      requestId, ip, after: { name: driver.name },
    });
    return driver;
  }

  // ---------- deliveries ----------
  async list({ auth, status, scheduledDate, vehicleId, customerId, search, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE d.organization_id = $1`;
    if (status) { params.push(status); where += ` AND d.status = $${params.length}`; }
    if (scheduledDate) { params.push(scheduledDate); where += ` AND d.scheduled_date = $${params.length}::date`; }
    if (vehicleId) { params.push(vehicleId); where += ` AND d.vehicle_id = $${params.length}`; }
    if (customerId) { params.push(customerId); where += ` AND d.customer_id = $${params.length}`; }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(d.delivery_no) LIKE $${params.length}
                     OR lower(d.customer_name) LIKE $${params.length}
                     OR lower(d.address) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT d.*, v.reg_no AS vehicle_reg_no, dr.name AS driver_name,
              si.invoice_no AS sales_invoice_no,
              COALESCE(i.item_count, 0)::int AS item_count,
              COUNT(*) OVER() AS _total
         FROM deliveries d
         LEFT JOIN vehicles v ON v.id = d.vehicle_id
         LEFT JOIN drivers dr ON dr.id = d.driver_id
         LEFT JOIN sales_invoices si ON si.id = d.sales_invoice_id
         LEFT JOIN (SELECT delivery_id, COUNT(*) AS item_count FROM delivery_items GROUP BY delivery_id) i
                ON i.delivery_id = d.id
        ${where}
        ORDER BY
          CASE d.status WHEN 'dispatched' THEN 0 WHEN 'loading' THEN 1 WHEN 'scheduled' THEN 2
                        WHEN 'pending' THEN 3 WHEN 'delivered' THEN 4 ELSE 5 END,
          d.scheduled_date ASC NULLS LAST,
          d.created_at DESC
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

  async get({ auth, deliveryId }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT d.*, v.reg_no AS vehicle_reg_no, dr.name AS driver_name
         FROM deliveries d
         LEFT JOIN vehicles v ON v.id = d.vehicle_id
         LEFT JOIN drivers dr ON dr.id = d.driver_id
        WHERE d.organization_id = $1 AND d.id = $2`,
      [ctx.organizationId, deliveryId],
    );
    if (!rows[0]) throw notFound('Delivery not found');
    const items = await query(
      ctx,
      `SELECT * FROM delivery_items WHERE delivery_id = $1 ORDER BY product_name`,
      [deliveryId],
    );
    return { ...rows[0], items: items.rows };
  }

  async create({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const delivery = await tx(ctx, async (client) => {
      const productIds = [...new Set(input.items.map((i) => i.productId))];
      const prodRes = await client.query(
        `SELECT id, name, sku FROM products
          WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND is_active`,
        [ctx.organizationId, productIds],
      );
      const prodById = new Map(prodRes.rows.map((p) => [p.id, p]));
      if (prodById.size !== productIds.length) throw notFound('One or more products do not exist');

      if (input.customerId) {
        const cRes = await client.query(
          `SELECT id, name, address, phone FROM customers WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, input.customerId],
        );
        if (!cRes.rows[0]) throw notFound('Customer not found');
      }

      const deliveryNo = await nextOrgDocumentNo(client, ctx.organizationId, 'delivery', 'DLV-');
      const { rows } = await client.query(
        `INSERT INTO deliveries
           (organization_id, branch_id, delivery_no, customer_id, customer_name,
            sales_invoice_id, quotation_id, address, zone, phone, status,
            delivery_charge, scheduled_date, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',$11,$12,$13,$14)
         RETURNING *`,
        [
          ctx.organizationId, input.branchId, deliveryNo, input.customerId ?? null,
          input.customerName, input.salesInvoiceId ?? null, input.quotationId ?? null,
          input.address, input.zone ?? null, input.phone ?? null,
          input.deliveryCharge, input.scheduledDate ?? null, input.notes ?? null, ctx.userId,
        ],
      );
      const created = rows[0];

      for (const item of input.items) {
        const p = prodById.get(item.productId);
        await client.query(
          `INSERT INTO delivery_items (organization_id, delivery_id, product_id, product_name, sku, qty, note)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [ctx.organizationId, created.id, p.id, p.name, p.sku, item.qty, item.note ?? null],
        );
      }
      return created;
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'delivery.created', entityType: 'delivery', entityId: delivery.id,
      requestId, ip, after: { deliveryNo: delivery.delivery_no, customer: delivery.customer_name },
    });
    return this.get({ auth, deliveryId: delivery.id });
  }

  async schedule({ auth, deliveryId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM deliveries WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, deliveryId],
      );
      if (!rows[0]) throw notFound('Delivery not found');
      // Failed runs can be rebooked for a retry; everything else is locked.
      if (!['pending', 'failed'].includes(rows[0].status)) {
        throw conflict(`Cannot schedule a delivery in state "${rows[0].status}"`);
      }

      const vRes = await client.query(
        `SELECT id FROM vehicles WHERE organization_id = $1 AND id = $2 AND is_active`,
        [ctx.organizationId, input.vehicleId],
      );
      if (!vRes.rows[0]) throw notFound('Vehicle not found');
      const dRes = await client.query(
        `SELECT id FROM drivers WHERE organization_id = $1 AND id = $2 AND is_active`,
        [ctx.organizationId, input.driverId],
      );
      if (!dRes.rows[0]) throw notFound('Driver not found');

      const upd = await client.query(
        `UPDATE deliveries
            SET status = 'scheduled', vehicle_id = $2, driver_id = $3,
                scheduled_date = COALESCE($4, scheduled_date),
                notes = COALESCE($5, notes), updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [deliveryId, input.vehicleId, input.driverId, input.scheduledDate ?? null, input.notes ?? null],
      );
      return upd.rows[0];
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'delivery.scheduled', entityType: 'delivery', entityId: deliveryId,
      requestId, ip, after: { deliveryNo: updated.delivery_no, scheduledDate: updated.scheduled_date },
    });
    return this.get({ auth, deliveryId });
  }

  /** Dispatch: mark loading complete and reserve the undelivered stock. */
  async dispatch({ auth, deliveryId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM deliveries WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, deliveryId],
      );
      const d = rows[0];
      if (!d) throw notFound('Delivery not found');
      if (!['scheduled', 'loading'].includes(d.status)) {
        throw conflict(`Cannot dispatch a delivery in state "${d.status}"`);
      }
      if (!d.vehicle_id || !d.driver_id) {
        throw conflict('Assign a vehicle and driver before dispatching');
      }

      const itemsRes = await client.query(
        `SELECT * FROM delivery_items WHERE delivery_id = $1 ORDER BY id FOR UPDATE`,
        [deliveryId],
      );
      const warehouseRes = await client.query(
        `SELECT id FROM warehouses
          WHERE organization_id = $1 AND branch_id = $2 AND is_active
          ORDER BY code LIMIT 1`,
        [ctx.organizationId, d.branch_id],
      );
      const warehouseId = warehouseRes.rows[0]?.id;
      if (!warehouseId) throw notFound('Branch warehouse not found');

      // Reserve the remaining (undelivered) portion of every line.
      const remainingIds = itemsRes.rows.map((i) => i.product_id);
      if (remainingIds.length > 0) {
        await client.query(
          `INSERT INTO inventory_balances (organization_id, warehouse_id, product_id, qty_on_hand, avg_cost)
           SELECT $1, $2, pid, 0, 0 FROM unnest($3::uuid[]) AS pid
           ON CONFLICT (warehouse_id, product_id) DO NOTHING`,
          [ctx.organizationId, warehouseId, remainingIds],
        );
        const balRes = await client.query(
          `SELECT id, product_id, qty_on_hand, qty_reserved, avg_cost
             FROM inventory_balances
            WHERE warehouse_id = $1 AND product_id = ANY($2::uuid[])
            FOR UPDATE`,
          [warehouseId, remainingIds],
        );
        const balByProduct = new Map(balRes.rows.map((b) => [b.product_id, b]));
        for (const item of itemsRes.rows) {
          const b = balByProduct.get(item.product_id);
          const outstanding = sub4(String(item.qty), String(item.delivered_qty ?? 0));
          if (Number(outstanding) <= 0) continue;
          await client.query(
            `UPDATE inventory_balances SET qty_reserved = qty_reserved + $2, updated_at = now() WHERE id = $1`,
            [b.id, outstanding],
          );
        }
      }

      const upd = await client.query(
        `UPDATE deliveries
            SET status = 'dispatched', attempts = attempts + 1, updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [deliveryId],
      );
      return upd.rows[0];
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'delivery.dispatched', entityType: 'delivery', entityId: deliveryId,
      requestId, ip, after: { deliveryNo: updated.delivery_no },
    });
    return this.get({ auth, deliveryId });
  }

  /** Record POD (partial allowed): converts delivered qty into 'sale' movements + releases reservations. */
  async recordPod({ auth, deliveryId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM deliveries WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, deliveryId],
      );
      const d = rows[0];
      if (!d) throw notFound('Delivery not found');
      if (d.status !== 'dispatched') {
        throw conflict(`Proof of delivery requires a dispatched lorry (current: ${d.status})`);
      }

      const itemsRes = await client.query(
        `SELECT * FROM delivery_items WHERE delivery_id = $1 ORDER BY id FOR UPDATE`,
        [deliveryId],
      );
      const byProduct = new Map(itemsRes.rows.map((i) => [i.product_id, i]));

      // Resolve delivered quantities: explicit per-product, else everything remaining.
      const deliveredMap = new Map();
      if (input.deliveredQty && input.deliveredQty.length > 0) {
        for (const entry of input.deliveredQty) {
          const item = byProduct.get(entry.productId);
          if (!item) throw notFound('A delivered product is not on this delivery');
          const outstanding = Number(sub4(String(item.qty), String(item.delivered_qty ?? 0)));
          if (Number(entry.qty) > outstanding + 1e-9) {
            throw conflict(`Delivered qty exceeds outstanding for ${item.product_name}`);
          }
          deliveredMap.set(entry.productId, entry.qty);
        }
      } else {
        for (const item of itemsRes.rows) {
          const outstanding = sub4(String(item.qty), String(item.delivered_qty ?? 0));
          if (Number(outstanding) > 0) deliveredMap.set(item.product_id, outstanding);
        }
      }

      const warehouseRes = await client.query(
        `SELECT id FROM warehouses
          WHERE organization_id = $1 AND branch_id = $2 AND is_active
          ORDER BY code LIMIT 1`,
        [ctx.organizationId, d.branch_id],
      );
      const warehouseId = warehouseRes.rows[0].id;

      const productIds = [...deliveredMap.keys()];
      if (productIds.length > 0) {
        const balRes = await client.query(
          `SELECT id, product_id, qty_on_hand, qty_reserved, avg_cost
             FROM inventory_balances
            WHERE warehouse_id = $1 AND product_id = ANY($2::uuid[])
            FOR UPDATE`,
          [warehouseId, productIds],
        );
        const balByProduct = new Map(balRes.rows.map((b) => [b.product_id, b]));

        for (const [productId, qty] of deliveredMap) {
          const b = balByProduct.get(productId);
          const item = byProduct.get(productId);
          if (!b) throw notFound(`No stock record for ${item.product_name}`);

          const newOnHand = sub4(String(b.qty_on_hand), String(qty));
          const newReserved = Number(b.qty_reserved) - Number(qty);

          await client.query(
            `UPDATE inventory_balances
                SET qty_on_hand = $2,
                    qty_reserved = GREATEST(0, $3::numeric),
                    updated_at = now()
              WHERE id = $1`,
            [b.id, newOnHand, String(newReserved)],
          );
          await client.query(
            `INSERT INTO stock_movements
               (organization_id, product_id, warehouse_id, movement_type, qty_delta,
                unit_cost, ref_type, ref_id, balance_after, performed_by, note)
             VALUES ($1,$2,$3,'sale',$4,$5,'delivery',$6,$7,$8,$9)`,
            [
              ctx.organizationId, productId, warehouseId, `-${qty}`, b.avg_cost,
              d.id, newOnHand, ctx.userId,
              `Delivery ${d.delivery_no} to ${d.customer_name} — ${input.receiverName}`,
            ],
          );
          await client.query(
            `UPDATE delivery_items
                SET delivered_qty = delivered_qty + $2
              WHERE id = $1`,
            [item.id, qty],
          );
        }
      }

      const freshItems = await client.query(
        `SELECT qty, delivered_qty FROM delivery_items WHERE delivery_id = $1`,
        [deliveryId],
      );
      const fullyDelivered = freshItems.rows.every(
        (i) => Number(i.delivered_qty) >= Number(i.qty) - 1e-9,
      );

      const proof = {
        receiverName: input.receiverName,
        nicNo: input.nicNo ?? null,
        note: input.note ?? null,
        signedAt: new Date().toISOString(),
      };
      const upd = await client.query(
        `UPDATE deliveries
            SET status = CASE WHEN $2::boolean THEN 'delivered' ELSE 'dispatched' END,
                delivered_at = CASE WHEN $2::boolean THEN now() ELSE delivered_at END,
                proof = $3::jsonb,
                updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [deliveryId, fullyDelivered, JSON.stringify(proof)],
      );
      return { delivery: upd.rows[0], fullyDelivered };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: result.fullyDelivered ? 'delivery.delivered' : 'delivery.partially_delivered',
      entityType: 'delivery', entityId: deliveryId,
      requestId, ip,
      after: { deliveryNo: result.delivery.delivery_no, receiver: input.receiverName },
    });
    return this.get({ auth, deliveryId });
  }

  async fail({ auth, deliveryId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM deliveries WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, deliveryId],
      );
      const d = rows[0];
      if (!d) throw notFound('Delivery not found');
      if (!['dispatched', 'scheduled', 'loading'].includes(d.status)) {
        throw conflict(`Cannot fail a delivery in state "${d.status}"`);
      }

      // Release any reservations still held for this lorry load.
      const itemsRes = await client.query(
        `SELECT * FROM delivery_items WHERE delivery_id = $1 FOR UPDATE`,
        [deliveryId],
      );
      const warehouseRes = await client.query(
        `SELECT id FROM warehouses
          WHERE organization_id = $1 AND branch_id = $2 AND is_active
          ORDER BY code LIMIT 1`,
        [ctx.organizationId, d.branch_id],
      );
      const warehouseId = warehouseRes.rows[0]?.id;
      if (warehouseId && itemsRes.rows.length > 0) {
        const ids = itemsRes.rows.map((i) => i.product_id);
        const balRes = await client.query(
          `SELECT id, product_id, qty_reserved FROM inventory_balances
            WHERE warehouse_id = $1 AND product_id = ANY($2::uuid[]) FOR UPDATE`,
          [warehouseId, ids],
        );
        for (const b of balRes.rows) {
          const item = itemsRes.rows.find((i) => i.product_id === b.product_id);
          const outstanding = sub4(String(item.qty), String(item.delivered_qty ?? 0));
          if (Number(outstanding) > 0) {
            await client.query(
              `UPDATE inventory_balances
                  SET qty_reserved = GREATEST(0, qty_reserved - $2), updated_at = now()
                WHERE id = $1`,
              [b.id, outstanding],
            );
          }
        }
      }

      const upd = await client.query(
        `UPDATE deliveries
            SET status = 'failed', failure_reason = $2, updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [deliveryId, input.reason],
      );
      return upd.rows[0];
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'delivery.failed', entityType: 'delivery', entityId: deliveryId,
      requestId, ip, after: { deliveryNo: updated.delivery_no, reason: input.reason },
    });
    return this.get({ auth, deliveryId });
  }

  async cancel({ auth, deliveryId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM deliveries WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, deliveryId],
      );
      if (!rows[0]) throw notFound('Delivery not found');
      if (!['pending', 'scheduled', 'failed'].includes(rows[0].status)) {
        throw conflict(`Cannot cancel a delivery in state "${rows[0].status}"`);
      }
      const upd = await client.query(
        `UPDATE deliveries SET status = 'cancelled', updated_at = now()
          WHERE id = $1 RETURNING *`,
        [deliveryId],
      );
      return upd.rows[0];
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'delivery.cancelled', entityType: 'delivery', entityId: deliveryId,
      requestId, ip, after: { deliveryNo: updated.delivery_no },
    });
    return updated;
  }
}

export function buildDeliveriesRouter() {
  const service = new DeliveryService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/vehicles',
    requirePermission('deliveries.read'),
    async (req, res, next) => {
      try { res.json({ data: await service.listVehicles({ auth: req.auth }) }); }
      catch (err) { next(err); }
    },
  );
  router.post(
    '/vehicles',
    requirePermission('deliveries.manage'),
    validate('body', createVehicleSchema),
    async (req, res, next) => {
      try {
        res.status(201).json({
          data: await service.createVehicle({
            auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/drivers',
    requirePermission('deliveries.read'),
    async (req, res, next) => {
      try { res.json({ data: await service.listDrivers({ auth: req.auth }) }); }
      catch (err) { next(err); }
    },
  );
  router.post(
    '/drivers',
    requirePermission('deliveries.manage'),
    validate('body', createDriverSchema),
    async (req, res, next) => {
      try {
        res.status(201).json({
          data: await service.createDriver({
            auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/',
    requirePermission('deliveries.read'),
    validate('query', deliveryQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.list({
          auth: req.auth,
          status: req.query.status,
          scheduledDate: req.query.scheduledDate,
          vehicleId: req.query.vehicleId,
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
    requirePermission('deliveries.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try { res.json({ data: await service.get({ auth: req.auth, deliveryId: req.params.id }) }); }
      catch (err) { next(err); }
    },
  );
  router.post(
    '/',
    requirePermission('deliveries.manage'),
    validate('body', createDeliverySchema),
    async (req, res, next) => {
      try {
        const d = await service.create({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: d });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/schedule',
    requirePermission('deliveries.manage'),
    validate('params', idParamSchema),
    validate('body', scheduleDeliverySchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.schedule({
            auth: req.auth, deliveryId: req.params.id, input: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/dispatch',
    requirePermission('deliveries.manage'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.dispatch({
            auth: req.auth, deliveryId: req.params.id, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/pod',
    requirePermission('deliveries.manage'),
    validate('params', idParamSchema),
    validate('body', partialDeliverSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.recordPod({
            auth: req.auth, deliveryId: req.params.id, input: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/fail',
    requirePermission('deliveries.manage'),
    validate('params', idParamSchema),
    validate('body', failDeliverySchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.fail({
            auth: req.auth, deliveryId: req.params.id, input: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/cancel',
    requirePermission('deliveries.manage'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.cancel({
            auth: req.auth, deliveryId: req.params.id, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { DeliveryService };
