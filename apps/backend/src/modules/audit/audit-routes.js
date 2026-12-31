import { Router } from 'express';
import { auditLogQuerySchema } from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query } from '../../database/pool.js';

/**
 * Audit log query API. RLS restricts rows to the caller's organization;
 * filters run inside the same tenant scope.
 */
export function buildAuditRouter() {
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('audit.read'),
    validate('query', auditLogQuerySchema),
    async (req, res, next) => {
      try {
        const ctx = {
          organizationId: req.auth.organizationId,
          userId: req.auth.userId,
        };
        const { page, pageSize, action, userId: filterUserId, from, to } = req.query;
        const params = [ctx.organizationId];
        let where = `WHERE organization_id = $1`;
        if (action) {
          params.push(action);
          where += ` AND action = $${params.length}`;
        }
        if (filterUserId) {
          params.push(filterUserId);
          where += ` AND user_id = $${params.length}`;
        }
        if (from) {
          params.push(`${from}T00:00:00+05:30`); // Colombo day boundary
          where += ` AND created_at >= $${params.length}`;
        }
        if (to) {
          params.push(`${to}T23:59:59+05:30`);
          where += ` AND created_at <= $${params.length}`;
        }
        const countRes = await query(
          ctx,
          `SELECT count(*)::int AS total FROM audit_logs ${where}`,
          params,
        );
        const offset = (page - 1) * pageSize;
        params.push(pageSize);
        const limitIdx = params.length;
        params.push(offset);
        const { rows } = await query(
          ctx,
          `SELECT id, organization_id, user_id, branch_id, action, entity_type, entity_id,
                  request_id, ip, before, after, created_at
             FROM audit_logs ${where}
            ORDER BY created_at DESC
            LIMIT $${limitIdx} OFFSET $${limitIdx + 1}`,
          params,
        );
        const total = countRes.rows[0].total;
        res.json({
          data: rows,
          meta: {
            pagination: {
              page,
              pageSize,
              total,
              totalPages: Math.max(1, Math.ceil(total / pageSize)),
            },
          },
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
