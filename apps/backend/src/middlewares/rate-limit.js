import rateLimit from 'express-rate-limit';

/**
 * In-process rate limiting for auth endpoints (Phase 1). Single-API-instance
 * deployments are fully covered; the Redis-backed limiter for multi-instance
 * deployments is a Phase 7 hardening item (documented in technical-risks.md).
 * Rate limiting is DISABLED in the test environment so suites can exercise
 * the login/lockout flows repeatedly (CI runs get the same benefit via
 * NODE_ENV=test).
 */
const limiter = (options) =>
  process.env.NODE_ENV === 'test'
    ? (_req, _res, next) => next()
    : rateLimit({ standardHeaders: 'draft-8', legacyHeaders: false, ...options });

export const loginLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: {
    error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' },
  },
});

export const passwordResetLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  message: {
    error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' },
  },
});

export const apiLimiter = limiter({
  windowMs: 60 * 1000,
  limit: 300,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many requests.' } },
});
