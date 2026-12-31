/**
 * Authentication middleware.
 *
 * Over a WAN database (~250ms RTT) every round trip hurts, so this hot path
 * is optimized hard:
 *  1. ONE query joins sessions + users + organizations (RLS-exempt tables)
 *     and ALSO sets the tenant GUC for the follow-up grants read.
 *  2. The grants read (user_role_branches is RLS-protected) runs on the SAME
 *     connection — the session-scoped GUC from step 1 is already active.
 *  3. A short-lived in-process cache (30s) skips the DB entirely for hot
 *     requests. Single-instance pilot: logout/revoke/role-change endpoints
 *     invalidate explicitly, so revocation is immediate in practice.
 */
import { getPool } from '../database/pool.js';
import { verifyAccessToken } from '../utils/tokens.js';
import { unauthenticated } from '../utils/errors.js';
import { getConfig } from '../config/env.js';

/**
 * @param {string} token
 * @returns {Promise<import('@hinton/shared-types').TokenClaims|null>}
 */
async function decodeToken(token) {
  return verifyAccessToken(token, getConfig().JWT_ACCESS_SECRET);
}

const AUTH_CACHE_TTL_MS = 30_000;

/** @type {Map<string, { auth: object, expiresAt: number }>} */
const authCache = new Map();

/** Invalidate a cached auth context (call on logout/revocation/password change). */
export function invalidateAuthSession(sessionId) {
  authCache.delete(sessionId);
}

/** Invalidate every cached context of a user (role changes, deactivation). */
export function invalidateAuthUser(userId) {
  for (const [sessionId, entry] of authCache) {
    if (entry.auth.userId === userId) authCache.delete(sessionId);
  }
}

async function loadAuthFromDb(sessionId, userId) {
  const client = await getPool().connect();
  try {
    // Step 1: session + user + org in one statement; the returned
    // set_config also arms the tenant GUC on THIS connection for step 2.
    const { rows } = await client.query(
      `SELECT s.id            AS session_id,
              s.revoked_at    AS session_revoked_at,
              s.expires_at    AS session_expires_at,
              s.branch_id     AS session_branch_id,
              u.id            AS user_id,
              u.is_active     AS user_active,
              u.must_change_password,
              o.id            AS org_id,
              o.status        AS org_status,
              set_config('app.current_tenant', o.id::text, false) AS _tenant_set
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         JOIN organizations o ON o.id = s.organization_id
        WHERE s.id = $1 AND s.user_id = $2`,
      [sessionId, userId],
    );

    const row = rows[0];
    if (!row) throw unauthenticated('Session no longer exists');
    if (row.session_revoked_at) throw unauthenticated('Session was revoked');
    if (new Date(row.session_expires_at).getTime() <= Date.now()) {
      throw unauthenticated('Session expired');
    }
    if (!row.user_active) throw unauthenticated('User is deactivated');
    if (row.org_status !== 'active') throw unauthenticated('Organization is suspended');

    // Step 2: effective permissions on the same connection (GUC armed).
    const grantsRes = await client.query(
      `SELECT DISTINCT rp.permission_key, urb.branch_id
         FROM user_role_branches urb
         JOIN role_permissions rp ON rp.role_id = urb.role_id
        WHERE urb.user_id = $1`,
      [row.user_id],
    );
    const permissions = new Set();
    const branchIds = new Set();
    for (const g of grantsRes.rows) {
      permissions.add(g.permission_key);
      if (g.branch_id !== null) branchIds.add(g.branch_id);
    }

    return {
      userId: row.user_id,
      organizationId: row.org_id,
      sessionId: row.session_id,
      sessionExpiresAt: row.session_expires_at,
      branchId: row.session_branch_id, // branch-bound PIN sessions
      loginMethod: null,
      isSuperAdmin: false,
      mustChangePassword: row.must_change_password,
      permissions,
      branchGrantIds: [...branchIds],
      permissionGrants: grantsRes.rows,
    };
  } finally {
    client.release();
  }
}

export async function authenticate(req, _res, next) {
  try {
    const header = req.get('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) throw unauthenticated('Missing bearer token');

    const claims = await decodeToken(match[1] ?? '');
    if (!claims) throw unauthenticated('Invalid or expired token');

    const cached = authCache.get(claims.session);
    if (cached && cached.expiresAt > Date.now()) {
      req.auth = cached.auth;
      return next();
    }

    const auth = await loadAuthFromDb(claims.session, claims.sub);
    authCache.set(claims.session, { auth, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
    // Opportunistic cleanup so the map cannot grow unbounded.
    if (authCache.size > 500) {
      const now = Date.now();
      for (const [k, v] of authCache) if (v.expiresAt <= now) authCache.delete(k);
    }

    req.auth = auth;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Route guard: requires the given permission.
 * Branch scoping: when the request carries an explicit branch (session-bound
 * branch or X-Branch-Id), a branch-scoped grant for a *different* branch
 * does not satisfy the permission.
 *
 * @param {string} permission
 */
export function requirePermission(permission) {
  return (req, _res, next) => {
    if (!req.auth) return next(unauthenticated());
    if (req.auth.isSuperAdmin) return next();
    if (!req.auth.permissions.has(permission)) {
      return next(
        Object.assign(new Error('You do not have permission to do that'), {
          status: 403,
          code: 'FORBIDDEN',
        }),
      );
    }
    // Branch-scope check for branch-targeted requests.
    const targetBranch = req.get('x-branch-id') ?? req.auth.branchId ?? null;
    if (targetBranch && req.auth.branchGrantIds.length > 0) {
      const allBranches = req.auth.branchGrantIds.includes(null);
      const hasThisBranch = req.auth.branchGrantIds.includes(targetBranch);
      if (!allBranches && !hasThisBranch) {
        return next(
          Object.assign(new Error('Your role is not granted in this branch'), {
            status: 403,
            code: 'FORBIDDEN',
          }),
        );
      }
    }
    next();
  };
}

// Check the actual destination of the stock movement, independent of request headers.
export function assertInventoryBranch(auth, permission, branchId) {
  const allowed = auth.permissionGrants.some(g =>
    g.permission_key === permission && (g.branch_id === null || g.branch_id === branchId));
  if (!allowed || (auth.branchId && auth.branchId !== branchId)) {
    throw Object.assign(new Error('You cannot update stock at this branch.'), {
      status: 403, code: 'FORBIDDEN',
    });
  }
}
