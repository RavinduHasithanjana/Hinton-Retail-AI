import { Router } from 'express';
import {
  createRoleSchema,
  createUserSchema,
  grantRoleSchema,
  idParamSchema,
  listQuerySchema,
  setPasswordSchema,
  setPinSchema,
  updateUserSchema,
  updateRolePermissionsSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { RoleService, UserService } from './user-service.js';

/** GET /users — paginated with meta.pagination. */
export function buildUserRouter() {
  const service = new UserService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('users.read'),
    validate('query', listQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.list({
          auth: req.auth,
          page: req.query.page,
          pageSize: req.query.pageSize,
          search: req.query.search,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/',
    requirePermission('users.manage'),
    validate('body', createUserSchema),
    async (req, res, next) => {
      try {
        const user = await service.create({
          auth: req.auth,
          input: req.body,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.status(201).json({ data: user });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/:id',
    requirePermission('users.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        const user = await service.get({ auth: req.auth, userId: req.params.id });
        res.json({ data: user });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/:id',
    requirePermission('users.manage'),
    validate('params', idParamSchema),
    validate('body', updateUserSchema),
    async (req, res, next) => {
      try {
        const patch = {};
        if ('fullName' in req.body) patch.full_name = req.body.fullName;
        if ('phone' in req.body) patch.phone = req.body.phone;
        if ('isActive' in req.body) patch.is_active = req.body.isActive;
        if ('mustChangePassword' in req.body)
          patch.must_change_password = req.body.mustChangePassword;
        const user = await service.update({
          auth: req.auth,
          userId: req.params.id,
          patch,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: user });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/roles',
    requirePermission('users.manage'),
    validate('params', idParamSchema),
    validate('body', grantRoleSchema),
    async (req, res, next) => {
      try {
        const result = await service.grantRole({
          auth: req.auth,
          userId: req.params.id,
          roleId: req.body.roleId,
          branchId: req.body.branchId ?? null,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    },
  );

  router.delete(
    '/:id/roles/:roleId',
    requirePermission('users.manage'),
    async (req, res, next) => {
      try {
        const result = await service.revokeRole({
          auth: req.auth,
          userId: req.params.id,
          roleId: req.params.roleId,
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
    '/:id/deactivate',
    requirePermission('users.manage'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        const result = await service.deactivate({
          auth: req.auth,
          userId: req.params.id,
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
    '/:id/unlock',
    requirePermission('users.manage'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        const result = await service.unlock({
          auth: req.auth,
          userId: req.params.id,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/:id/password',
    requirePermission('users.manage'),
    validate('params', idParamSchema),
    validate('body', setPasswordSchema),
    async (req, res, next) => {
      try {
        const result = await service.setPassword({
          auth: req.auth,
          userId: req.params.id,
          newPassword: req.body.newPassword,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/:id/pin',
    requirePermission('users.manage'),
    validate('params', idParamSchema),
    validate('body', setPinSchema),
    async (req, res, next) => {
      try {
        const result = await service.setPin({
          auth: req.auth,
          userId: req.params.id,
          pin: req.body.pin,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

/** /roles and /permissions. */
export function buildRoleRouter() {
  const service = new RoleService();
  const router = Router();
  router.use(authenticate);

  router.get('/', requirePermission('roles.read'), async (req, res, next) => {
    try {
      res.json({ data: await service.list({ auth: req.auth }) });
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/:id',
    requirePermission('roles.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.get({ auth: req.auth, roleId: req.params.id }) });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/',
    requirePermission('roles.manage'),
    validate('body', createRoleSchema),
    async (req, res, next) => {
      try {
        const role = await service.create({
          auth: req.auth,
          input: req.body,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.status(201).json({ data: role });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/:id/permissions',
    requirePermission('roles.manage'),
    validate('params', idParamSchema),
    validate('body', updateRolePermissionsSchema),
    async (req, res, next) => {
      try {
        const role = await service.updatePermissions({
          auth: req.auth,
          roleId: req.params.id,
          permissions: req.body.permissions,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: role });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

/** GET /permissions — the catalog (roles.read). */
export function buildPermissionRouter() {
  const service = new RoleService();
  const router = Router();
  router.use(authenticate);
  router.get('/', requirePermission('roles.read'), async (req, res, next) => {
    try {
      res.json({ data: await service.listPermissions() });
    } catch (err) {
      next(err);
    }
  });
  return router;
}
