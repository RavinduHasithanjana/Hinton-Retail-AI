/**
 * Branches & warehouses repository — every query is tenant-scoped (WHERE
 * organization_id) AND protected by RLS.
 */
import { query } from '../../database/pool.js';

export class BranchRepository {
  async list(ctx, { search }) {
    const params = [ctx.organizationId];
    let sql = `SELECT id, organization_id, code, name, phone, address, is_active, created_at
                 FROM branches WHERE organization_id = $1`;
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      sql += ` AND (lower(name) LIKE $2 OR lower(code) LIKE $2)`;
    }
    sql += ` ORDER BY code`;
    const { rows } = await query(ctx, sql, params);
    return rows;
  }

  async findById(ctx, id) {
    const { rows } = await query(
      ctx,
      `SELECT id, organization_id, code, name, phone, address, is_active, created_at
         FROM branches WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  async create(ctx, { code, name, phone, address }) {
    const { rows } = await query(
      ctx,
      `INSERT INTO branches (organization_id, code, name, phone, address)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, organization_id, code, name, phone, address, is_active, created_at`,
      [ctx.organizationId, code, name, phone ?? null, address ?? null],
    );
    return rows[0];
  }

  async update(ctx, id, patch) {
    const fields = Object.keys(patch);
    if (fields.length === 0) return this.findById(ctx, id);
    const sets = fields.map((f, i) => `${f} = $${i + 3}`).join(', ');
    const { rows } = await query(
      ctx,
      `UPDATE branches SET ${sets}, updated_at = now()
        WHERE organization_id = $1 AND id = $2
        RETURNING id, organization_id, code, name, phone, address, is_active, created_at`,
      [ctx.organizationId, id, ...fields.map((f) => patch[f])],
    );
    return rows[0] ?? null;
  }

  async listWarehouses(ctx, branchId) {
    const { rows } = await query(
      ctx,
      `SELECT w.id, w.organization_id, w.branch_id, w.code, w.name, w.is_active, w.created_at
         FROM warehouses w
        WHERE w.organization_id = $1 AND ($2::uuid IS NULL OR w.branch_id = $2)
        ORDER BY w.code`,
      [ctx.organizationId, branchId],
    );
    return rows;
  }

  async createWarehouse(ctx, branchId, { code, name }) {
    const { rows } = await query(
      ctx,
      `INSERT INTO warehouses (organization_id, branch_id, code, name)
       VALUES ($1, $2, $3, $4)
       RETURNING id, organization_id, branch_id, code, name, is_active, created_at`,
      [ctx.organizationId, branchId, code, name],
    );
    return rows[0];
  }
}
