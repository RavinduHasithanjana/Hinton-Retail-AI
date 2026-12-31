import { Router } from 'express';
import {
  idParamSchema,
  loginSchema,
  pinLoginSchema,
  refreshSchema,
  registerSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
} from '@hinton/validation';
import { authenticate } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { loginLimiter, passwordResetLimiter } from '../../middlewares/rate-limit.js';
import { AuthController } from './auth-controller.js';
import { AuthRepository } from './auth-repository.js';
import { AuthService } from './auth-service.js';
import { systemQuery, query } from '../../database/pool.js';
import { unauthenticated } from '../../utils/errors.js';

/** GET /auth/me — user + organization + (session) branch + effective permissions.
 *  WAN-optimized: 3 DB round trips total (1 system + 1 tenant GUC + 1 tenant
 *  statement) instead of 7 sequential queries. */
async function buildMeProfile(auth) {
  // Round trip 1 (RLS-exempt tables): user + organization in one statement.
  const userRes = await systemQuery(
    `SELECT u.id, u.organization_id, u.email, u.full_name, u.phone, u.is_active,
            u.must_change_password, u.last_login_at,
            o.id AS org_id, o.name AS org_name, o.legal_name AS org_legal_name,
            o.slug AS org_slug, o.registration_no AS org_registration_no,
            o.tax_number AS org_tax_number, o.default_currency AS org_default_currency,
            o.default_timezone AS org_default_timezone, o.phone AS org_phone,
            o.email AS org_email, o.address AS org_address, o.logo_url AS org_logo_url,
            o.subscription_plan AS org_subscription_plan,
            o.subscription_status AS org_subscription_status, o.status AS org_status,
            o.created_at AS org_created_at, o.updated_at AS org_updated_at
       FROM users u
       JOIN organizations o ON o.id = u.organization_id
      WHERE u.id = $1`,
    [auth.userId],
  );
  const row = userRes.rows[0];
  if (!row) throw unauthenticated('User not found');

  // Round trips 2+3 (tenant context): roles and (for PIN sessions) the bound
  // branch, fetched as JSON in ONE statement.
  const ctx = { organizationId: auth.organizationId, userId: auth.userId };
  const combinedRes = await query(
    ctx,
    `SELECT
       (SELECT json_agg(x ORDER BY x.name)
          FROM (
            SELECT r.id, r.key, r.name, urb.branch_id
              FROM user_role_branches urb
              JOIN roles r ON r.id = urb.role_id
             WHERE urb.user_id = $1
          ) x
       ) AS roles,
       (SELECT to_json(b)
          FROM branches b
         WHERE b.organization_id = $2 AND b.id = $3
       ) AS branch`,
    [auth.userId, auth.organizationId, auth.branchId],
  );
  const roles = combinedRes.rows[0]?.roles ?? [];
  const branch = combinedRes.rows[0]?.branch ?? null;

  return {
    user: {
      id: row.id,
      organizationId: row.organization_id,
      email: row.email,
      fullName: row.full_name,
      phone: row.phone,
      isActive: row.is_active,
      mustChangePassword: row.must_change_password,
      lastLoginAt: row.last_login_at,
      roles,
    },
    organization: {
      id: row.org_id,
      name: row.org_name,
      legalName: row.org_legal_name,
      slug: row.org_slug,
      registrationNo: row.org_registration_no,
      taxNumber: row.org_tax_number,
      defaultCurrency: row.org_default_currency,
      defaultTimezone: row.org_default_timezone,
      phone: row.org_phone,
      email: row.org_email,
      address: row.org_address,
      logoUrl: row.org_logo_url,
      subscriptionPlan: row.org_subscription_plan,
      subscriptionStatus: row.org_subscription_status,
      status: row.org_status,
      createdAt: row.org_created_at,
      updatedAt: row.org_updated_at,
    },
    branch,
    permissions: [...auth.permissions],
  };
}

export function buildAuthRouter() {
  const service = new AuthService({ repository: new AuthRepository() });
  const controller = new AuthController(service);
  const router = Router();

  // Public, rate-limited endpoints.
  router.post(
    '/register',
    loginLimiter,
    validate('body', registerSchema),
    controller.register,
  );
  router.post('/login', loginLimiter, validate('body', loginSchema), controller.login);
  router.post(
    '/pin/login',
    loginLimiter,
    validate('body', pinLoginSchema),
    controller.pinLogin,
  );
  router.post('/refresh', loginLimiter, validate('body', refreshSchema), controller.refresh);
  router.post(
    '/password/forgot',
    passwordResetLimiter,
    validate('body', forgotPasswordSchema),
    controller.forgotPassword,
  );
  router.post(
    '/password/reset',
    passwordResetLimiter,
    validate('body', resetPasswordSchema),
    controller.resetPassword,
  );

  // Authenticated endpoints.
  router.get('/me', authenticate, async (req, res, next) => {
    try {
      const me = await buildMeProfile(req.auth);
      res.json({ data: me });
    } catch (err) {
      next(err);
    }
  });
  router.post('/logout', authenticate, controller.logout);
  router.post('/logout-all', authenticate, controller.logoutAll);
  router.post(
    '/password/change',
    authenticate,
    validate('body', changePasswordSchema),
    controller.changePassword,
  );
  router.get('/sessions', authenticate, controller.listSessions);
  router.delete(
    '/sessions/:id',
    authenticate,
    validate('params', idParamSchema),
    controller.revokeSession,
  );

  return router;
}
