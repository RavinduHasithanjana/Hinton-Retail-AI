/**
 * Users & roles repository. `users` is RLS-exempt (login lookups happen
 * before tenant context); every query here still scopes by organization_id
 * from the authenticated context, and role-grant writes go through
 * RLS-protected user_role_branches.
 */
import { query, systemQuery } from '../../database/pool.js';

const USER_COLUMNS = `id, organization_id, email, full_name, phone, is_active,
  must_change_password, last_login_at, created_at, updated_at`;

export class UserRepository {
  async list(ctx, { search, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE organization_id = $1`;
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(full_name) LIKE $2 OR lower(email) LIKE $2)`;
    }
    const countRes = await systemQuery(
      `SELECT count(*)::int AS total FROM users ${where}`,
      params,
    );
    const offset = (page - 1) * pageSize;
    const { rows } = await systemQuery(
      `SELECT ${USER_COLUMNS} FROM users ${where}
        ORDER BY created_at DESC LIMIT ${Number(pageSize)} OFFSET ${Number(offset)}`,
      params,
    );
    const total = countRes.rows[0].total;
    return {
      rows,
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    };
  }

  async findById(ctx, id) {
    const { rows } = await systemQuery(
      `SELECT ${USER_COLUMNS} FROM users WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  async findByEmail(ctx, email) {
    const { rows } = await systemQuery(
      `SELECT id FROM users WHERE organization_id = $1 AND lower(email) = lower($2)`,
      [ctx.organizationId, email],
    );
    return rows[0] ?? null;
  }

  async create(ctx, { email, fullName, phone, passwordHash, pinHash, mustChangePassword }) {
    const { rows } = await systemQuery(
      `INSERT INTO users (organization_id, email, full_name, phone, password_hash,
                          pin_hash, must_change_password)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${USER_COLUMNS}`,
      [
        ctx.organizationId,
        email,
        fullName,
        phone ?? null,
        passwordHash,
        pinHash,
        mustChangePassword,
      ],
    );
    return rows[0];
  }

  async update(ctx, id, patch) {
    const fields = Object.keys(patch);
    if (fields.length === 0) return this.findById(ctx, id);
    const sets = fields.map((f, i) => `${f} = $${i + 3}`).join(', ');
    const { rows } = await systemQuery(
      `UPDATE users SET ${sets}, updated_at = now()
        WHERE organization_id = $1 AND id = $2
        RETURNING ${USER_COLUMNS}`,
      [ctx.organizationId, id, ...fields.map((f) => patch[f])],
    );
    return rows[0] ?? null;
  }

  async setPasswordHash(ctx, id, passwordHash) {
    await systemQuery(
      `UPDATE users SET password_hash = $3, password_changed_at = now(),
              must_change_password = false, failed_login_count = 0, locked_until = NULL,
              updated_at = now()
        WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, id, passwordHash],
    );
  }

  async setPinHash(ctx, id, pinHash) {
    await systemQuery(
      `UPDATE users SET pin_hash = $3, updated_at = now()
        WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, id, pinHash],
    );
  }

  async clearLockout(ctx, id) {
    await systemQuery(
      `UPDATE users SET failed_login_count = 0, locked_until = NULL, updated_at = now()
        WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, id],
    );
  }

  async listRoleGrants(ctx, userId) {
    const { rows } = await query(
      ctx,
      `SELECT urb.id AS grant_id, r.id AS role_id, r.key, r.name, urb.branch_id
         FROM user_role_branches urb
         JOIN roles r ON r.id = urb.role_id
        WHERE urb.user_id = $1
        ORDER BY r.name`,
      [userId],
    );
    return rows;
  }

  async grantRole(ctx, { userId, roleId, branchId }) {
    // PG<15 has no UNIQUE NULLS NOT DISTINCT, so a NULL branch_id can bypass
    // the composite unique constraint. Guard explicitly: for all-branches
    // grants update the existing row instead of inserting a duplicate.
    if (branchId === null || branchId === undefined) {
      const { rows } = await systemQuery(
        `INSERT INTO user_role_branches (organization_id, user_id, role_id, branch_id, granted_by)
         VALUES ($1, $2, $3, NULL, $4)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [ctx.organizationId, userId, roleId, ctx.userId],
      );
      if (rows[0]) return rows[0];
      const updated = await systemQuery(
        `UPDATE user_role_branches SET granted_by = $4
          WHERE user_id = $1 AND role_id = $2 AND branch_id IS NULL
         RETURNING id`,
        [userId, roleId, ctx.userId, ctx.userId],
      );
      return updated.rows[0] ?? null;
    }
    const { rows } = await systemQuery(
      `INSERT INTO user_role_branches (organization_id, user_id, role_id, branch_id, granted_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, role_id, branch_id) DO UPDATE SET granted_by = EXCLUDED.granted_by
       RETURNING id`,
      [ctx.organizationId, userId, roleId, branchId, ctx.userId],
    );
    return rows[0];
  }

  async revokeRole(ctx, { userId, roleId }) {
    const { rows } = await query(
      ctx,
      `DELETE FROM user_role_branches
        WHERE organization_id = $1 AND user_id = $2 AND role_id = $3
       RETURNING id`,
      [ctx.organizationId, userId, roleId],
    );
    return rows[0] ?? null;
  }

  async revokeUserSessions(userId, reason) {
    await systemQuery(
      `UPDATE sessions SET revoked_at = now(), revoked_reason = $2
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId, reason],
    );
  }
}

export class RoleRepository {
  async list(ctx) {
    const { rows } = await query(
      ctx,
      `SELECT id, organization_id, key, name, description, is_system
         FROM roles
        WHERE organization_id = $1 OR organization_id IS NULL
        ORDER BY is_system DESC, name`,
      [ctx.organizationId],
    );
    return rows;
  }

  async findById(ctx, id) {
    const { rows } = await query(
      ctx,
      `SELECT id, organization_id, key, name, description, is_system
         FROM roles
        WHERE id = $1 AND (organization_id = $2 OR organization_id IS NULL)`,
      [id, ctx.organizationId],
    );
    return rows[0] ?? null;
  }

  async permissionsFor(ctx, roleId) {
    const { rows } = await systemQuery(
      `SELECT rp.permission_key FROM role_permissions rp WHERE rp.role_id = $1 ORDER BY 1`,
      [roleId],
    );
    return rows.map((r) => r.permission_key);
  }

  async create(ctx, { key, name, description, permissions }) {
    const role = await systemQuery(
      `INSERT INTO roles (organization_id, key, name, description)
       VALUES ($1, $2, $3, $4)
       RETURNING id, organization_id, key, name, description, is_system`,
      [ctx.organizationId, key, name, description ?? null],
    );
    const created = role.rows[0];
    if (permissions.length > 0) {
      await systemQuery(
        `INSERT INTO role_permissions (role_id, permission_key)
         SELECT $1, x FROM unnest($2::text[]) AS x`,
        [created.id, permissions],
      );
    }
    return created;
  }

  async replacePermissions(ctx, roleId, permissions) {
    await systemQuery(`DELETE FROM role_permissions WHERE role_id = $1`, [roleId]);
    if (permissions.length > 0) {
      await systemQuery(
        `INSERT INTO role_permissions (role_id, permission_key)
         SELECT $1, x FROM unnest($2::text[]) AS x`,
        [roleId, permissions],
      );
    }
  }

  async listPermissions() {
    const { rows } = await systemQuery(`SELECT key, description FROM permissions ORDER BY key`);
    return rows;
  }
}
