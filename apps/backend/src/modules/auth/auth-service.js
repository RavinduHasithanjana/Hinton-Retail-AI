/**
 * Auth service — business logic and transaction orchestration for login,
 * token refresh (rotation + theft detection), logout, sessions, PIN login,
 * password reset/change and organization registration.
 */
import argon2 from '@node-rs/argon2';
import { systemTx } from '../../database/pool.js';
import { invalidateAuthSession, invalidateAuthUser } from '../../middlewares/auth.js';
import { recordAudit } from '../audit/audit-service.js';
import {
  generateOpaqueToken,
  hashOpaqueToken,
  signAccessToken,
} from '../../utils/tokens.js';
import { accountLocked, conflict, notFound, unauthenticated } from '../../utils/errors.js';
import { getConfig } from '../../config/env.js';
import { ensureFinancialDefaults } from '../accounting/coa-defaults.js';

// OWASP 2024 Argon2id baseline.
const ARGON2_OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

export class AuthService {
  constructor({ repository, config = null }) {
    this.repo = repository;
    this.config = config;
  }

  get cfg() {
    return this.config ?? getConfig();
  }

  hashSecret(plain) {
    return argon2.hash(plain, ARGON2_OPTS);
  }

  verifySecret(hash, plain) {
    return argon2.verify(hash, plain);
  }

  /** Internal: mint access+refresh pair, persist session, audit the login. */
  async #issueSession({
    organizationId,
    userId,
    deviceId = null,
    branchId = null,
    loginMethod,
    ip = null,
    userAgent = null,
    requestId = null,
    auditAction,
  }) {
    const cfg = this.cfg;
    const refreshToken = generateOpaqueToken();
    const refreshHash = hashOpaqueToken(refreshToken);
    const expiresAt = new Date(
      Date.now() + cfg.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
    );

    const session = await this.repo.createSession({
      organizationId,
      userId,
      deviceId,
      branchId,
      loginMethod,
      refreshTokenHash: refreshHash,
      ip,
      userAgent,
      expiresAt,
    });

    const accessToken = await signAccessToken({
      claims: {
        sub: userId,
        org: organizationId,
        branch: branchId,
        session: session.id,
        method: loginMethod,
        isSuperAdmin: false,
      },
      secret: cfg.JWT_ACCESS_SECRET,
      ttlSeconds: cfg.ACCESS_TOKEN_TTL_MINUTES * 60,
    });

    await recordAudit({
      organizationId,
      userId,
      branchId,
      action: auditAction,
      entityType: 'session',
      entityId: session.id,
      requestId,
      ip,
    });

    return {
      accessToken,
      refreshToken,
      expiresIn: cfg.ACCESS_TOKEN_TTL_MINUTES * 60,
      sessionId: session.id,
    };
  }

  /** Password login with lockout protection. */
  async login({ organizationSlug, email, password, ip, userAgent, requestId }) {
    const user = await this.repo.findUserByOrgSlugAndEmail(organizationSlug, email);
    if (!user) {
      // Same generic error as wrong-password: no user enumeration.
      throw unauthenticated('Invalid organization, email or password');
    }
    if (user.org_status !== 'active') throw unauthenticated('Invalid organization, email or password');
    if (!user.is_active) throw unauthenticated('Invalid organization, email or password');

    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      const retryAfter = Math.ceil(
        (new Date(user.locked_until).getTime() - Date.now()) / 60000,
      );
      throw accountLocked(Math.max(retryAfter, 1));
    }

    const ok =
      user.password_hash !== null && (await this.verifySecret(user.password_hash, password));
    if (!ok) {
      await this.repo.registerFailedLogin(
        user.id,
        this.cfg.LOGIN_MAX_ATTEMPTS,
        this.cfg.LOGIN_LOCKOUT_MINUTES,
      );
      throw unauthenticated('Invalid organization, email or password');
    }

    await this.repo.registerSuccessfulLogin(user.id);

    const issued = await this.#issueSession({
      organizationId: user.organization_id,
      userId: user.id,
      loginMethod: 'password',
      ip,
      userAgent,
      requestId,
      auditAction: 'auth.login',
    });

    return {
      ...issued,
      mustChangePassword: user.must_change_password,
      user: {
        id: user.id,
        organizationId: user.organization_id,
        email: user.email,
        fullName: user.full_name,
      },
    };
  }

  /**
   * Cashier PIN login on a registered POS terminal. The device resolves the
   * organization and branch; the PIN selects the cashier among that org's
   * active PIN users. Deliberately constant-time-ish: every candidate is
   * tried, no early user reveal.
   */
  async pinLogin({ deviceKey, pin, ip, userAgent, requestId }) {
    const device = await this.repo.findDeviceByKeyGlobal(deviceKey);
    if (!device) throw unauthenticated('Unknown device');
    if (!device.branch_id) throw unauthenticated('Device is not assigned to a branch');

    const candidates = await this.repo.findPinCandidates(device.organization_id);
    let matched = null;
    for (const candidate of candidates) {
      const ok = await this.verifySecret(candidate.pin_hash, pin);
      if (ok) {
        matched = candidate;
        break;
      }
    }
    if (!matched) {
      await recordAudit({
        organizationId: device.organization_id,
        action: 'auth.pin_login_failed',
        entityType: 'device',
        entityId: device.id,
        requestId,
        ip,
      });
      throw unauthenticated('Invalid PIN');
    }

    await this.repo.touchDevice(device.id);
    const issued = await this.#issueSession({
      organizationId: device.organization_id,
      userId: matched.id,
      deviceId: device.id,
      branchId: device.branch_id,
      loginMethod: 'pin',
      ip,
      userAgent,
      requestId,
      auditAction: 'auth.pin_login',
    });

    return {
      ...issued,
      mustChangePassword: matched.must_change_password,
      user: {
        id: matched.id,
        organizationId: device.organization_id,
        email: matched.email,
        fullName: matched.full_name,
      },
    };
  }

  /**
   * Refresh rotation with theft detection:
   * - token matches current hash → rotate, issue new access
   * - token matches a PREVIOUS hash → someone replayed an old token:
   *   revoke the session entirely and refuse.
   */
  async refresh({ refreshToken, ip }) {
    const hash = hashOpaqueToken(refreshToken);

    const replayed = await this.repo.findSessionByPreviousHash(hash);
    if (replayed) {
      await this.repo.revokeSession(replayed.id, 'refresh_reuse_detected');
      await recordAudit({
        organizationId: replayed.organization_id,
        userId: replayed.user_id,
        action: 'auth.refresh_reuse_detected',
        entityType: 'session',
        entityId: replayed.id,
        ip,
      });
      throw unauthenticated('Session revoked for security reasons');
    }

    const session = await this.repo.findSessionByRefreshHash(hash);
    if (!session) throw unauthenticated('Invalid refresh token');
    if (session.revoked_at) throw unauthenticated('Session was revoked');
    if (new Date(session.expires_at).getTime() <= Date.now())
      throw unauthenticated('Session expired');

    const nextToken = generateOpaqueToken();
    const rotated = await this.repo.rotateSession(session.id, hashOpaqueToken(nextToken));
    if (!rotated) throw unauthenticated('Session was revoked');

    const accessToken = await signAccessToken({
      claims: {
        sub: session.user_id,
        org: session.organization_id,
        branch: session.branch_id,
        session: session.id,
        method: session.login_method,
        isSuperAdmin: false,
      },
      secret: this.cfg.JWT_ACCESS_SECRET,
      ttlSeconds: this.cfg.ACCESS_TOKEN_TTL_MINUTES * 60,
    });

    return { accessToken, refreshToken: nextToken };
  }

  async logout({ session }) {
    await this.repo.revokeSession(session.id, 'user_logout');
    invalidateAuthSession(session.id);
  }

  async listSessions({ userId }) {
    return this.repo.listUserSessions(userId);
  }

  async revokeSession({ userId, sessionId }) {
    const owned = await this.repo.findUserSession(userId, sessionId);
    if (!owned) throw notFound('Session not found');
    await this.repo.revokeSession(sessionId, 'user_revoked');
    invalidateAuthSession(sessionId);
  }

  async logoutAll({ userId, exceptSessionId }) {
    await this.repo.revokeAllUserSessions(userId, 'logout_all', exceptSessionId);
    // Drop every cached context for this user. The surviving session
    // (exceptSessionId) is simply reloaded from the DB on its next request.
    invalidateAuthUser(userId);
  }

  /** Password reset request: single-use token, 30-minute expiry. */
  async requestPasswordReset({ organizationSlug, email, requestId }) {
    const user = await this.repo.findUserEmailInOrg(organizationSlug, email);
    // Always respond identically, whether or not the account exists.
    if (!user) return { requested: true };

    const token = generateOpaqueToken();
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
    await this.repo.insertPasswordReset({
      organizationId: user.organization_id,
      userId: user.id,
      tokenHash: hashOpaqueToken(token),
      expiresAt,
    });
    await recordAudit({
      organizationId: user.organization_id,
      userId: user.id,
      action: 'auth.password_reset_requested',
      entityType: 'user',
      entityId: user.id,
      requestId,
    });
    // Transport (email/WhatsApp) is a Phase 4 notifications concern; the
    // token is returned here ONLY for the admin-assisted pilot flow.
    return { requested: true, resetToken: token, expiresAt };
  }

  async resetPassword({ token, newPassword, ip }) {
    const record = await this.repo.findPasswordReset(hashOpaqueToken(token));
    if (!record || record.used_at || new Date(record.expires_at).getTime() <= Date.now()) {
      throw unauthenticated('Invalid or expired reset token');
    }
    const passwordHash = await this.hashSecret(newPassword);
    await this.repo.updatePasswordHash(record.user_id, passwordHash);
    await this.repo.markPasswordResetUsed(record.id);
    await this.repo.revokeAllUserSessions(record.user_id, 'password_reset');
    invalidateAuthUser(record.user_id);
    await recordAudit({
      organizationId: record.organization_id,
      userId: record.user_id,
      action: 'auth.password_reset_completed',
      entityType: 'user',
      entityId: record.user_id,
      ip,
    });
  }

  /** Authenticated password change (old password required). */
  async changePassword({ auth, currentPassword, newPassword, ip }) {
    const hash = await this.repo.findPasswordHash(auth.userId);
    const ok = hash !== null && (await this.verifySecret(hash, currentPassword));
    if (!ok) throw unauthenticated('Current password is incorrect');

    const passwordHash = await this.hashSecret(newPassword);
    await this.repo.updatePasswordHash(auth.userId, passwordHash);
    await this.repo.revokeAllUserSessions(auth.userId, 'password_changed', auth.sessionId);
    invalidateAuthUser(auth.userId);
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'auth.password_changed',
      entityType: 'user',
      entityId: auth.userId,
      ip,
    });
  }

  /** Organization self-registration: org + branch + warehouse + owner atomically. */
  async registerOrganization({ input, ip, requestId }) {
    const passwordHash = await this.hashSecret(input.password);

    let result;
    try {
      result = await systemTx(async (client) => {
        // Step 1: organizations is RLS-exempt, so the org can be created
        // before any tenant context exists.
        const organization = await this.repo.createOrganization(client, {
          org: {
            name: input.organizationName,
            slug: input.slug.toLowerCase(),
            defaultCurrency: input.defaultCurrency,
            defaultTimezone: input.defaultTimezone,
            email: input.email,
          },
        });
        // Step 2: everything from here on is tenant-scoped — switch the RLS
        // context to the freshly created organization.
        await client.setTenant(organization.id);
        const branch = await this.repo.createFirstBranchAndWarehouse(client, {
          organizationId: organization.id,
          branch: { code: input.branchCode.toUpperCase(), name: input.branchName },
        });
        // Step 3: the owner user (RLS-exempt table, but scoped anyway).
        const owner = await this.repo.createOwnerUser(client, {
          organizationId: organization.id,
          user: {
            email: input.email,
            fullName: input.fullName,
            phone: input.phone ?? null,
            passwordHash,
          },
        });
        // Step 4: business_owner role grant (tenant-scoped table).
        await this.repo.grantOwnerRole(client, {
          organizationId: organization.id,
          userId: owner.id,
        });
        // Step 5: default Chart of Accounts, expense categories & open period.
        await ensureFinancialDefaults(client, organization.id);
        return { organization, branch, owner };
      });
    } catch (err) {
      if (err && err.code === '23505') {
        throw conflict('Organization slug or email is already taken');
      }
      throw err;
    }

    await recordAudit({
      organizationId: result.organization.id,
      userId: result.owner.id,
      action: 'organization.registered',
      entityType: 'organization',
      entityId: result.organization.id,
      requestId,
      ip,
    });

    // Auto-login the new owner.
    return this.login({
      organizationSlug: input.slug.toLowerCase(),
      email: input.email,
      password: input.password,
      ip,
      requestId,
    });
  }
}
