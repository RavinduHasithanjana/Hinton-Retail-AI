/**
 * Audit log writer. Append-only: the application never updates or deletes
 * audit_logs rows. RLS admits rows whose organization matches the tenant
 * GUC (or platform rows with NULL org).
 */
import { query } from '../../database/pool.js';

/**
 * @param {object} params
 * @param {string|null} [params.organizationId]
 * @param {string|null} [params.userId]
 * @param {string|null} [params.branchId]
 * @param {string} params.action e.g. 'auth.login', 'users.created'
 * @param {string|null} [params.entityType]
 * @param {string|null} [params.entityId]
 * @param {string|null} [params.requestId]
 * @param {string|null} [params.ip]
 * @param {unknown} [params.before]
 * @param {unknown} [params.after]
 */
export async function recordAudit({
  organizationId = null,
  userId = null,
  branchId = null,
  action,
  entityType = null,
  entityId = null,
  requestId = null,
  ip = null,
  before = null,
  after = null,
}) {
  await query(
    { organizationId, userId },
    `INSERT INTO audit_logs
       (organization_id, user_id, branch_id, action, entity_type, entity_id,
        request_id, ip, before, after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      organizationId,
      userId,
      branchId,
      action,
      entityType,
      entityId,
      requestId,
      ip,
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
    ],
  );
}
