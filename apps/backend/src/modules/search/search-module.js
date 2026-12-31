/**
 * Global quick search (`Ctrl+K`) across Products, Customers, Suppliers & Sales.
 * Every domain branch is permission-gated server-side; zero cost/credit leaks.
 */
import { Router } from 'express';
import { globalSearchQuerySchema } from '@hinton/validation';
import { authenticate } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query } from '../../database/pool.js';

export function buildSearchRouter() {
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    validate('query', globalSearchQuerySchema),
    async (req, res, next) => {
      try {
        const ctx = { organizationId: req.auth.organizationId, userId: req.auth.userId };
        const perms = req.auth.permissions;
        const like = `%${req.query.q.toLowerCase()}%`;

        const [products, customers, suppliers, sales] = await Promise.all([
          perms.has('products.read')
            ? query(
                ctx,
                `SELECT id, sku, name, retail_price
                   FROM products
                  WHERE organization_id = $1 AND is_active
                    AND (lower(name) LIKE $2 OR lower(sku) LIKE $2 OR barcode LIKE $2)
                  ORDER BY lower(name) LIMIT 6`,
                [ctx.organizationId, like],
              ).then((r) => r.rows)
            : Promise.resolve([]),
          perms.has('customers.read')
            ? query(
                ctx,
                `SELECT id, code, name, phone, customer_type
                   FROM customers
                  WHERE organization_id = $1 AND is_active
                    AND (lower(name) LIKE $2 OR lower(code) LIKE $2 OR COALESCE(phone, '') LIKE $2)
                  ORDER BY lower(name) LIMIT 6`,
                [ctx.organizationId, like],
              ).then((r) => r.rows)
            : Promise.resolve([]),
          perms.has('suppliers.read')
            ? query(
                ctx,
                `SELECT id, code, name, phone
                   FROM suppliers
                  WHERE organization_id = $1 AND is_active
                    AND (lower(name) LIKE $2 OR lower(code) LIKE $2 OR COALESCE(phone, '') LIKE $2)
                  ORDER BY lower(name) LIMIT 6`,
                [ctx.organizationId, like],
              ).then((r) => r.rows)
            : Promise.resolve([]),
          perms.has('sales.read')
            ? query(
                ctx,
                `SELECT si.id, si.invoice_no, si.total, si.status, c.name AS customer_name
                   FROM sales_invoices si
                   LEFT JOIN customers c ON c.id = si.customer_id
                  WHERE si.organization_id = $1
                    AND (lower(si.invoice_no) LIKE $2 OR lower(COALESCE(c.name, '')) LIKE $2)
                  ORDER BY si.created_at DESC LIMIT 6`,
                [ctx.organizationId, like],
              ).then((r) => r.rows)
            : Promise.resolve([]),
        ]);

        res.json({ data: { products, customers, suppliers, sales } });
      } catch (err) { next(err); }
    },
  );

  return router;
}
