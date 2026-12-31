import { z } from 'zod';
import dotenv from 'dotenv';

/**
 * Environment configuration. Validated once at boot; the process refuses to
 * start with an invalid or missing configuration rather than failing at
 * runtime with undefined behavior.
 *
 * DATABASE_URL (as given by managed providers) takes precedence over the
 * discrete POSTGRES_* variables.
 */

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  API_PREFIX: z.string().default('/api/v1'),

  DATABASE_URL: z.string().url().optional(),
  POSTGRES_HOST: z.string().default('localhost'),
  POSTGRES_PORT: z.coerce.number().int().default(5432),
  POSTGRES_DB: z.string().default('hinton_dev'),
  POSTGRES_USER: z.string().default('hinton'),
  POSTGRES_PASSWORD: z.string().default(''),
  // auto: SSL when connecting to a non-local host; require/disable force it
  POSTGRES_SSL: z.enum(['auto', 'require', 'disable']).default('auto'),

  JWT_ACCESS_SECRET: z.string().min(48, 'JWT_ACCESS_SECRET must be at least 48 chars'),
  JWT_REFRESH_SECRET: z.string().min(48, 'JWT_REFRESH_SECRET must be at least 48 chars'),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().min(5).max(120).default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(60).default(14),

  LOGIN_MAX_ATTEMPTS: z.coerce.number().int().min(3).max(20).default(5),
  LOGIN_LOCKOUT_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),

  CORS_ORIGIN: z.string().default('http://localhost:5173'),

  DEFAULT_CURRENCY: z.string().length(3).default('LKR'),
  DEFAULT_TIMEZONE: z.string().default('Asia/Colombo'),

  // Hinton AI narration layer (Phase 6) — entirely OPTIONAL. Tools compute
  // every figure deterministically; when no provider key is configured the
  // assistant answers from the deterministic planner alone.
  AI_API_KEY: z.string().optional(),
  AI_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  AI_MODEL: z.string().default('gpt-4o-mini'),
});

/** @typedef {{ host: string, port: number, database: string, user: string, password: string, ssl: boolean, sslRejectUnauthorized: boolean }} PostgresConnection */

/**
 * @param {string} url
 * @returns {PostgresConnection}
 */
function parseDatabaseUrl(url) {
  const parsed = new URL(url);
  const sslmode = parsed.searchParams.get('sslmode') ?? parsed.searchParams.get('ssl');
  const host = parsed.hostname;
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  return {
    host,
    port: parsed.port ? Number(parsed.port) : 5432,
    database: parsed.pathname.replace(/^\//, '') || 'postgres',
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    ssl: sslmode ? sslmode !== 'disable' : !local,
    // Provider CAs (Neon/Supabase/RDS) are not pinned; dev/managed certs only.
    sslRejectUnauthorized: false,
  };
}

/**
 * @param {z.infer<typeof envSchema>} raw
 * @returns {PostgresConnection}
 */
function resolvePostgres(raw) {
  // HINTON_TARGET_DB overrides the target database (tests, ops tooling).
  const targetDb = process.env.HINTON_TARGET_DB || null;
  if (raw.DATABASE_URL) {
    const conn = parseDatabaseUrl(raw.DATABASE_URL);
    return { ...conn, database: targetDb ?? conn.database };
  }

  const local =
    raw.POSTGRES_HOST === 'localhost' ||
    raw.POSTGRES_HOST === '127.0.0.1' ||
    raw.POSTGRES_HOST === '::1';
  const ssl =
    raw.POSTGRES_SSL === 'require' || (raw.POSTGRES_SSL === 'auto' && !local);
  return {
    host: raw.POSTGRES_HOST,
    port: raw.POSTGRES_PORT,
    database: targetDb ?? raw.POSTGRES_DB,
    user: raw.POSTGRES_USER,
    password: raw.POSTGRES_PASSWORD,
    ssl,
    sslRejectUnauthorized: false,
  };
}

let cached = null;

/**
 * @param {boolean} [force] re-read env (tests use this)
 * @returns {z.infer<typeof envSchema> & { postgres: PostgresConnection, isProduction: boolean, isTest: boolean }}
 */
export function getConfig(force = false) {
  if (cached && !force) return cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n  ${issues.join('\n  ')}`);
  }
  cached = {
    ...parsed.data,
    postgres: resolvePostgres(parsed.data),
    isProduction: parsed.data.NODE_ENV === 'production',
    isTest: parsed.data.NODE_ENV === 'test',
  };
  return cached;
}
