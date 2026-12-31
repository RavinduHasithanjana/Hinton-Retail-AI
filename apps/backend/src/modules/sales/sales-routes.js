import { Router } from 'express';
import {
  createSaleSchema,
  idParamSchema,
  saleQuerySchema,
  saleReturnSchema,
  voidSaleSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { SalesService } from './sales-service.js';

export function buildSalesRouter() {
  const service = new SalesService();
  const router = Router();
  router.use(authenticate);

  // Create a POS invoice. Idempotency-Key header is mandatory (POS terminals
  // generate one per bill attempt; retries are deduplicated server-side).
  router.post(
    '/',
    requirePermission('sales.write'),
    validate('body', createSaleSchema),
    async (req, res, next) => {
      try {
        const result = await service.createSale({
          auth: req.auth,
          input: req.body,
          idempotencyKey: req.get('idempotency-key') ?? null,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.status(result.replayed ? 200 : 201).json({ data: result.data, ...(result.replayed ? { meta: { replayed: true } } : {}) });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/',
    requirePermission('sales.read'),
    validate('query', saleQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.list({
          auth: req.auth,
          status: req.query.status,
          customerId: req.query.customerId,
          billType: req.query.billType,
          from: req.query.from,
          to: req.query.to,
          search: req.query.search,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/:id',
    requirePermission('sales.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        const invoice = await service.get({ auth: req.auth, invoiceId: req.params.id });
        res.json({ data: invoice });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/void',
    requirePermission('sales.void'),
    validate('params', idParamSchema),
    validate('body', voidSaleSchema),
    async (req, res, next) => {
      try {
        const result = await service.void({
          auth: req.auth,
          invoiceId: req.params.id,
          reason: req.body.reason,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/returns',
    requirePermission('sales.return'),
    validate('params', idParamSchema),
    validate('body', saleReturnSchema),
    async (req, res, next) => {
      try {
        const result = await service.returnItems({
          auth: req.auth,
          invoiceId: req.params.id,
          input: req.body,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.status(201).json({ data: result });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
