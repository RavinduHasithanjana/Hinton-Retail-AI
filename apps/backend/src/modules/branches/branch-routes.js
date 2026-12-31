import { Router } from 'express';
import {
  createBranchSchema,
  createWarehouseSchema,
  idParamSchema,
  listQuerySchema,
  updateBranchSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { BranchService } from './branch-service.js';

export function buildBranchRouter() {
  const service = new BranchService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('branches.read'),
    validate('query', listQuerySchema),
    async (req, res, next) => {
      try {
        const branches = await service.list({
          auth: req.auth,
          search: req.query.search,
        });
        res.json({ data: branches });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/',
    requirePermission('branches.manage'),
    validate('body', createBranchSchema),
    async (req, res, next) => {
      try {
        const branch = await service.create({
          auth: req.auth,
          input: req.body,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.status(201).json({ data: branch });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/:id',
    requirePermission('branches.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        const branch = await service.get({ auth: req.auth, branchId: req.params.id });
        res.json({ data: branch });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/:id',
    requirePermission('branches.manage'),
    validate('params', idParamSchema),
    validate('body', updateBranchSchema),
    async (req, res, next) => {
      try {
        const patch = {};
        if ('name' in req.body) patch.name = req.body.name;
        if ('phone' in req.body) patch.phone = req.body.phone;
        if ('address' in req.body) patch.address = req.body.address;
        const branch = await service.update({
          auth: req.auth,
          branchId: req.params.id,
          patch,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: branch });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/:id/warehouses',
    requirePermission('branches.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        const warehouses = await service.listWarehouses({
          auth: req.auth,
          branchId: req.params.id,
        });
        res.json({ data: warehouses });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/warehouses',
    requirePermission('branches.manage'),
    validate('params', idParamSchema),
    validate('body', createWarehouseSchema),
    async (req, res, next) => {
      try {
        const warehouse = await service.createWarehouse({
          auth: req.auth,
          branchId: req.params.id,
          input: req.body,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.status(201).json({ data: warehouse });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
