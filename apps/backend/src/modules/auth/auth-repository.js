/**
 * Auth repository — parameterized SQL only. `users`, `sessions`, `devices`
 * and `password_resets` are RLS-exempt tables resolved before a tenant
 * context exists (login, refresh, device registration); every query still
 * scopes by organization/user explicitly.
 */
import { systemQuery } from '../../database/pool.js';

export class AuthRepository {
  /** Find a user by (organization slug, email) for password login. */
  async findUserByOrgSlugAndEmail(slug, email) {
    const { rows } = await systemQuery(
      `SELECT u.id, u.organization_id, u.email, u.full_name, u.password_hash,
              u.pin_hash, u.is_active, u.is_super_admin, u.must_change_password,
              u.failed_login_count, u.locked_until, u.last_login_at,
              o.id AS org_id, o.name AS org_name, o.slug AS org_slug, o.status AS org_status
         FROM users u
         JOIN organizations o ON o.id = u.organization_id
        WHERE lower(o.slug) = lower($1) AND lower(u.email) = lower($2)`,
      [slug, email],
    );
    return rows[0] ?? null;
  }

  /** All active users with a PIN in the given organization (PIN login candidates). */
  async findPinCandidates(organizationId) {
    const { rows } = await systemQuery(
      `SELECT u.id, u.organization_id, u.email, u.full_name, u.pin_hash,
              u.is_active, u.is_super_admin, u.must_change_password
         FROM users u
        WHERE u.organization_id = $1 AND u.pin_hash IS NOT NULL AND u.is_active`,
      [organizationId],
    );
    return rows;
  }

  /** Register a failed password attempt; returns updated row. */
  async registerFailedLogin(userId, maxAttempts, lockoutMinutes) {
    const { rows } = await systemQuery(
      `UPDATE users
          SET failed_login_count = failed_login_count + 1,
              locked_until = CASE
                WHEN failed_login_count + 1 >= $2
                  THEN now() + make_interval(mins => $3)
                ELSE locked_until
              END,
              updated_at = now()
        WHERE id = $1
        RETURNING failed_login_count, locked_until`,
      [userId, maxAttempts, lockoutMinutes],
    );
    return rows[0] ?? null;
  }

  /** Successful password login: clear counters, stamp last_login_at. */
  async registerSuccessfulLogin(userId) {
    await systemQuery(
      `UPDATE users
          SET failed_login_count = 0, locked_until = NULL, last_login_at = now(),
              updated_at = now()
        WHERE id = $1`,
      [userId],
    );
  }

  async setMustChangePassword(userId, value) {
    await systemQuery(
      `UPDATE users SET must_change_password = $2, updated_at = now() WHERE id = $1`,
      [userId, value],
    );
  }

  async updatePasswordHash(userId, passwordHash) {
    await systemQuery(
      `UPDATE users
          SET password_hash = $2, password_changed_at = now(),
              failed_login_count = 0, locked_until = NULL, updated_at = now()
        WHERE id = $1`,
      [userId, passwordHash],
    );
  }

  /** Create a login session; returns the row. */
  async createSession({
    organizationId,
    userId,
    deviceId = null,
    branchId = null,
    loginMethod,
    refreshTokenHash,
    ip = null,
    userAgent = null,
    expiresAt,
  }) {
    const { rows } = await systemQuery(
      `INSERT INTO sessions
         (organization_id, user_id, device_id, branch_id, login_method,
          refresh_token_hash, ip, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, expires_at, created_at`,
      [
        organizationId,
        userId,
        deviceId,
        branchId,
        loginMethod,
        refreshTokenHash,
        ip,
        userAgent,
        expiresAt,
      ],
    );
    return rows[0];
  }

  /** Find an ACTIVE session by its current refresh hash. */
  async findSessionByRefreshHash(hash) {
    const { rows } = await systemQuery(
      `SELECT s.id, s.user_id, s.organization_id, s.branch_id, s.login_method,
              s.expires_at, s.revoked_at, s.rotation_count
         FROM sessions s
        WHERE s.refresh_token_hash = $1`,
      [hash],
    );
    return rows[0] ?? null;
  }

  /**
   * Reuse detection: a token matching a session's PREVIOUS (already rotated)
   * hash means the old token was replayed — the session must be revoked.
   */
  async findSessionByPreviousHash(hash) {
    const { rows } = await systemQuery(
      `SELECT id, user_id, organization_id FROM sessions
        WHERE previous_refresh_hash = $1 AND revoked_at IS NULL`,
      [hash],
    );
    return rows[0] ?? null;
  }

  /** Rotate the refresh token of a session (single row, guarded update). */
  async rotateSession(sessionId, newHash) {
    const { rows } = await systemQuery(
      `UPDATE sessions
          SET previous_refresh_hash = refresh_token_hash,
              refresh_token_hash = $2,
              rotation_count = rotation_count + 1,
              last_used_at = now()
        WHERE id = $1 AND revoked_at IS NULL
        RETURNING id`,
      [sessionId, newHash],
    );
    return rows[0] ?? null;
  }

  async touchSession(sessionId) {
    await systemQuery(`UPDATE sessions SET last_used_at = now() WHERE id = $1`, [sessionId]);
  }

  async revokeSession(sessionId, reason) {
    const { rows } = await systemQuery(
      `UPDATE sessions SET revoked_at = now(), revoked_reason = $2
        WHERE id = $1 AND revoked_at IS NULL
        RETURNING id`,
      [sessionId, reason],
    );
    return rows[0] ?? null;
  }

  async revokeAllUserSessions(userId, reason, exceptSessionId = null) {
    const { rows } = await systemQuery(
      `UPDATE sessions SET revoked_at = now(), revoked_reason = $2
        WHERE user_id = $1 AND revoked_at IS NULL
          AND ($3::uuid IS NULL OR id <> $3::uuid)
        RETURNING id`,
      [userId, reason, exceptSessionId],
    );
    return rows;
  }

  async listUserSessions(userId) {
    const { rows } = await systemQuery(
      `SELECT s.id, s.user_id, s.device_id, s.branch_id, s.login_method, s.ip,
              s.user_agent, s.created_at, s.last_used_at, s.expires_at,
              s.revoked_at, d.name AS device_name
         FROM sessions s
         LEFT JOIN devices d ON d.id = s.device_id
        WHERE s.user_id = $1
        ORDER BY s.created_at DESC
        LIMIT 100`,
      [userId],
    );
    return rows;
  }

  async findUserSession(userId, sessionId) {
    const { rows } = await systemQuery(
      `SELECT id FROM sessions WHERE user_id = $1 AND id = $2`,
      [userId, sessionId],
    );
    return rows[0] ?? null;
  }

  async findDeviceByKey(organizationId, deviceKey) {
    const { rows } = await systemQuery(
      `SELECT id, organization_id, branch_id, name, device_kind, last_seen_at
         FROM devices
        WHERE organization_id = $1 AND device_key = $2`,
      [organizationId, deviceKey],
    );
    return rows[0] ?? null;
  }

  /**
   * PIN login resolves the org FROM the device key, so this must look the
   * device up before any tenant context exists. Devices are RLS-exempt and
   * (organization_id, device_key) is unique, so at most one row matches.
   */
  async findDeviceByKeyGlobal(deviceKey) {
    const { rows } = await systemQuery(
      `SELECT id, organization_id, branch_id, name
         FROM devices WHERE device_key = $1`,
      [deviceKey],
    );
    return rows[0] ?? null;
  }

  async findPasswordHash(userId) {
    const { rows } = await systemQuery(
      `SELECT password_hash FROM users WHERE id = $1`,
      [userId],
    );
    return rows[0]?.password_hash ?? null;
  }

  async touchDevice(deviceId) {
    await systemQuery(`UPDATE devices SET last_seen_at = now() WHERE id = $1`, [deviceId]);
  }

  async insertPasswordReset({ organizationId, userId, tokenHash, expiresAt }) {
    await systemQuery(
      `INSERT INTO password_resets (organization_id, user_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [organizationId, userId, tokenHash, expiresAt],
    );
  }

  async findPasswordReset(tokenHash) {
    const { rows } = await systemQuery(
      `SELECT id, organization_id, user_id, expires_at, used_at
         FROM password_resets WHERE token_hash = $1`,
      [tokenHash],
    );
    return rows[0] ?? null;
  }

  async markPasswordResetUsed(id) {
    await systemQuery(`UPDATE password_resets SET used_at = now() WHERE id = $1`, [id]);
  }

  async findUserEmailInOrg(slug, email) {
    const { rows } = await systemQuery(
      `SELECT u.id, u.organization_id, u.email
         FROM users u JOIN organizations o ON o.id = u.organization_id
        WHERE lower(o.slug) = lower($1) AND lower(u.email) = lower($2)`,
      [slug, email],
    );
    return rows[0] ?? null;
  }

  /** Organization bootstrap (registration). Step 1: insert the organization
   *  itself (organizations is RLS-exempt). Caller MUST set the tenant GUC
   *  via client.setTenant() before the follow-up steps below. */
  async createOrganization(client, { org }) {
    const orgRes = await client.query(
      `INSERT INTO organizations
         (name, slug, default_currency, default_timezone, phone, email)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, name, slug, default_currency, default_timezone, status`,
      [org.name, org.slug, org.defaultCurrency, org.defaultTimezone,
       org.phone ?? null, org.email ?? null],
    );
    return orgRes.rows[0];
  }

  /** Bootstrap step 2 (requires tenant GUC set to the new org): first branch + warehouse. */
  async createFirstBranchAndWarehouse(client, { organizationId, branch }) {
    const branchRes = await client.query(
      `INSERT INTO branches (organization_id, code, name)
       VALUES ($1, $2, $3) RETURNING id, code, name`,
      [organizationId, branch.code, branch.name],
    );
    await client.query(
      `INSERT INTO warehouses (organization_id, branch_id, code, name)
       VALUES ($1, $2, $3, $4)`,
      [organizationId, branchRes.rows[0].id, `${branch.code}-WH`, `${branch.name} Warehouse`],
    );
    return branchRes.rows[0];
  }

  /** Bootstrap step 3: the owner user (users is RLS-exempt). */
  async createOwnerUser(client, { organizationId, user }) {
    const userRes = await client.query(
      `INSERT INTO users (organization_id, email, full_name, phone, password_hash, must_change_password)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, email, full_name, organization_id`,
      [organizationId, user.email, user.fullName, user.phone ?? null, user.passwordHash, false],
    );
    return userRes.rows[0];
  }

  /** Bootstrap step 4 (requires tenant GUC): grant the business_owner system role. */
  async grantOwnerRole(client, { organizationId, userId }) {
    await client.query(
      `INSERT INTO user_role_branches (organization_id, user_id, role_id)
       SELECT $1, $2, r.id FROM roles r
        WHERE r.organization_id IS NULL AND r.key = 'business_owner'
       ON CONFLICT DO NOTHING`,
      [organizationId, userId],
    );
  }
}
