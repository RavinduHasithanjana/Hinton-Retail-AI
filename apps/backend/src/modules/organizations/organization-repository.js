/**
 * Organizations repository. All queries are tenant-scoped through the RLS
 * context (req.auth.organizationId) — enforced both by the WHERE clause and
 * by row-level security.
 */
import { query } from '../../database/pool.js';

export class OrganizationRepository {
  async findById(ctx, id) {
    const { rows } = await query(
      ctx,
      `SELECT id, name, legal_name, slug, registration_no, tax_number,
              default_currency, default_timezone, phone, email, address, logo_url,
              subscription_plan, subscription_status, status, created_at, updated_at
         FROM organizations
        WHERE id = $1`,
      [id],
    );
    return rows[0] ?? null;
  }

  async update(ctx, id, patch) {
    const fields = Object.keys(patch);
    if (fields.length === 0) return this.findById(ctx, id);
    const sets = fields.map((f, i) => `${f} = $${i + 2}`).join(', ');
    const { rows } = await query(
      ctx,
      `UPDATE organizations SET ${sets}, updated_at = now()
        WHERE id = $1
        RETURNING id, name, legal_name, slug, registration_no, tax_number,
                  default_currency, default_timezone, phone, email, address, logo_url,
                  subscription_plan, subscription_status, status, created_at, updated_at`,
      [id, ...fields.map((f) => patch[f])],
    );
    return rows[0] ?? null;
  }

  async getSetting(ctx, organizationId, key) {
    const { rows } = await query(
      ctx,
      `SELECT value FROM application_settings WHERE organization_id = $1 AND key = $2`,
      [organizationId, key],
    );
    return rows[0]?.value ?? null;
  }

  async upsertSetting(ctx, organizationId, key, value, updatedBy) {
    const { rows } = await query(
      ctx,
      `INSERT INTO application_settings (organization_id, key, value, updated_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (organization_id, key)
         DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING key, value`,
      [organizationId, key, JSON.stringify(value), updatedBy],
    );
    return rows[0];
  }

  async listSettings(ctx, organizationId) {
    const { rows } = await query(
      ctx,
      `SELECT key, value FROM application_settings WHERE organization_id = $1 ORDER BY key`,
      [organizationId],
    );
    return rows;
  }
}
