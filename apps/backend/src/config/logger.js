import pino from 'pino';
import { getConfig } from './env.js';

/**
 * Structured JSON logging. Sensitive fields are redacted at the transport
 * level so secrets never reach logs, even accidentally.
 */
export function createLogger() {
  const config = getConfig();
  return pino({
    level: config.isTest ? 'silent' : config.isProduction ? 'info' : 'debug',
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.body.password',
        'req.body.newPassword',
        'req.body.currentPassword',
        'req.body.pin',
        'req.body.token',
        'req.body.refreshToken',
        'res.headers["set-cookie"]',
      ],
      censor: '[redacted]',
    },
    base: { service: 'hinton-backend' },
  });
}
