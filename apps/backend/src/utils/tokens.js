import { createHash, randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';

/**
 * Token utilities.
 *
 * - Refresh tokens and password-reset tokens are 256-bit random strings.
 *   They are stored ONLY as SHA-256 hashes (high-entropy secrets need no
 *   slow hash; Argon2id is reserved for human-chosen passwords/PINs).
 * - Access tokens are short-lived JWTs (HS256 via jose) signed with
 *   JWT_ACCESS_SECRET.
 */

/** @returns {string} 256-bit opaque token (URL-safe) */
export function generateOpaqueToken() {
  return randomBytes(32).toString('base64url');
}

/** @returns {string} sha256 hex of a high-entropy secret */
export function hashOpaqueToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Sign an access token.
 * @param {object} params
 * @param {import('@hinton/shared-types').TokenClaims} params.claims
 * @param {string} params.secret
 * @param {number} params.ttlSeconds
 */
export async function signAccessToken({ claims, secret, ttlSeconds }) {
  return new SignJWT({
    org: claims.org,
    branch: claims.branch,
    session: claims.session,
    method: claims.method,
    isSuperAdmin: claims.isSuperAdmin,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.sub)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
    .sign(new TextEncoder().encode(secret));
}

/**
 * Verify an access token; returns null when invalid/expired (never throws).
 * @returns {Promise<import('@hinton/shared-types').TokenClaims|null>}
 */
export async function verifyAccessToken(token, secret) {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      algorithms: ['HS256'],
    });
    if (!payload.sub || !payload.org || !payload.session) return null;
    return {
      sub: /** @type {string} */ (payload.sub),
      org: /** @type {string} */ (payload.org),
      branch: /** @type {string|null} */ (payload.branch ?? null),
      session: /** @type {string} */ (payload.session),
      method: /** @type {'password'|'pin'} */ (payload.method ?? 'password'),
      isSuperAdmin: Boolean(payload.isSuperAdmin),
    };
  } catch {
    return null;
  }
}
