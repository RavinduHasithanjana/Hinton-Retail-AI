/**
 * Devices module — POS terminal/desktop registration for PIN login.
 * `devices` is RLS-exempt (devices identify themselves before a user
 * session exists); every query scopes by organization_id explicitly.
 */
import { Router } from 'express';
import { registerDeviceSchema, listQuerySchema } from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, systemQuery } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';

export class DeviceRepository {
  async list(ctx, { search }) {
    const params = [ctx.organizationId];
    let sql = `SELECT d.id, d.organization_id, d.branch_id, d.device_key, d.name,
                      d.device_kind, d.app_version, d.last_seen_at, d.created_at,
                      b.name AS branch_name
                 FROM devices d
                 LEFT JOIN branches b ON b.id = d.branch_id
                WHERE d.organization_id = $1`;
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      sql += ` AND (lower(d.name) LIKE $2 OR lower(d.device_key) LIKE $2)`;
    }
    sql += ` ORDER BY d.created_at DESC`;
    const { rows } = await systemQuery(sql, params);
    return rows;
  }

  async findByKey(ctx, deviceKey) {
    const { rows } = await systemQuery(
      `SELECT id FROM devices WHERE organization_id = $1 AND device_key = $2`,
      [ctx.organizationId, deviceKey],
    );
    return rows[0] ?? null;
  }

  async create(ctx, input) {
    const { rows } = await systemQuery(
      `INSERT INTO devices (organization_id, branch_id, device_key, name, device_kind,
                            app_version, registered_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, organization_id, branch_id, device_key, name, device_kind,
                 app_version, last_seen_at, created_at`,
      [
        ctx.organizationId,
        input.branchId ?? null,
        input.deviceKey,
        input.name,
        input.deviceKind,
        input.appVersion ?? null,
        ctx.userId,
      ],
    );
    return rows[0];
  }

  /** Validate the branch belongs to this org (branch is tenant-scoped). */
  async assertBranchExists(ctx, branchId) {
    const { rows } = await query(
      ctx,
      `SELECT id FROM branches WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, branchId],
    );
    if (!rows[0]) throw notFound('Branch not found');
  }
}

export class DeviceService {
  constructor({ repository = new DeviceRepository() } = {}) {
    this.repo = repository;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async list({ auth, search }) {
    return this.repo.list(this.#ctx(auth), { search });
  }

  async register({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    if (await this.repo.findByKey(ctx, input.deviceKey)) {
      throw conflict('A device with this key is already registered');
    }
    if (input.branchId) await this.repo.assertBranchExists(ctx, input.branchId);
    const device = await this.repo.create(ctx, input);
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'device.registered',
      entityType: 'device',
      entityId: device.id,
      requestId,
      ip,
      after: { deviceKey: device.device_key, branchId: device.branch_id },
    });
    return device;
  }
}

export function buildDeviceRouter() {
  const service = new DeviceService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('settings.terminal.manage'),
    validate('query', listQuerySchema),
    async (req, res, next) => {
      try {
        const devices = await service.list({ auth: req.auth, search: req.query.search });
        res.json({ data: devices });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/',
    requirePermission('settings.terminal.manage'),
    validate('body', registerDeviceSchema),
    async (req, res, next) => {
      try {
        const device = await service.register({
          auth: req.auth,
          input: req.body,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.status(201).json({ data: device });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
