/**
 * Test environment helpers.
 *
 * The DB role on the pilot server has no CREATE DATABASE privilege, so the
 * suite cannot provision a separate scratch database. Instead it uses a
 * dedicated SCHEMA namespace (`hinton_test`) inside the configured database:
 * dropped and recreated per run, then migrations are applied into it via
 * `PGOPTIONS`/`search_path`. This keeps test data fully isolated from the
 * dev/business data (different schema, same physical database).
 *
 * When no database is reachable (no URL configured), every integration
 * suite self-skips with clear guidance, so `pnpm test` still passes with
 * the unit tests.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig } from '../../src/config/env.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const BACKEND_ROOT = join(__dirname, '..', '..');

export const TEST_SCHEMA = process.env.HINTON_TEST_SCHEMA || 'hinton_test';

/** Minimal secrets so config validation passes in the test process. */
export function setupTestEnv() {
  process.env.NODE_ENV = 'test';
  process.env.JWT_ACCESS_SECRET ||= 'test-access-secret-0123456789abcdef0123456789abcdef';
  process.env.JWT_REFRESH_SECRET ||= 'test-refresh-secret-fedcba9876543210fedcba9876543210';
  process.env.LOGIN_MAX_ATTEMPTS = '5';
  process.env.LOGIN_LOCKOUT_MINUTES = '15';
  process.env.ACCESS_TOKEN_TTL_MINUTES = '15';
  // Everything (app pool AND migrations) targets the test schema.
  process.env.PGOPTIONS = `-c search_path=${TEST_SCHEMA},public`;
}

/** @returns {import('pg').Pool} fresh admin pool bound to the configured DB. */
async function adminPool() {
  const { postgres } = getConfig(true);
  const { default: pgmod } = await import('pg');
  return new pgmod.Pool({
    host: postgres.host,
    port: postgres.port,
    database: postgres.database,
    user: postgres.user,
    password: postgres.password,
    ssl: postgres.ssl ? { rejectUnauthorized: false } : undefined,
    max: 1,
    connectionTimeoutMillis: 8000,
  });
}

let availability = null;

/**
 * Provisions the scratch schema (drop + create + migrate).
 * Memoized; returns true when usable, false otherwise (suites skip).
 */
export async function ensureTestDatabase() {
  if (availability !== null) return availability;
  availability = false;
  let pool;
  try {
    pool = await adminPool();
    await pool.query('SELECT 1');
    await pool.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    await pool.end();
    pool = null;

    // Migrations into the fresh schema (search_path via PGOPTIONS).
    const res = spawnSync(
      process.execPath,
      [join(BACKEND_ROOT, 'src', 'database', 'migrate.js'), 'up'],
      {
        cwd: BACKEND_ROOT,
          env: { ...process.env, PGOPTIONS: `-c search_path=${TEST_SCHEMA},public` },
          encoding: 'utf8',
          timeout: 600_000, // remote DB latency
        },
      );
      if (res.status !== 0) {
      console.error('migrations failed on scratch schema:\n', res.stdout, res.stderr);
      return false;
    }

    // Seed the scratch schema: the permission catalog + 8 system roles come
    // from the seed, not the migration — registration and RBAC tests depend
    // on them existing. The phase 2 catalog seed provides products/stock
    // for the sales tests (it requires the wl-perera org from seed 1).
    for (const seedScript of ['seed.js', 'seed-catalog.js', 'seed-finance.js']) {
      const seedRes = spawnSync(
        process.execPath,
        [join(BACKEND_ROOT, 'src', 'database', 'seeds', seedScript)],
        {
          cwd: BACKEND_ROOT,
          env: { ...process.env, PGOPTIONS: `-c search_path=${TEST_SCHEMA},public` },
          encoding: 'utf8',
          timeout: 600_000, // remote DB latency: 54 products × movement checks
        },
      );
      if (seedRes.status !== 0) {
        console.error(`seed failed (${seedScript}):\n`, seedRes.stdout, seedRes.stderr);
        return false;
      }
    }
    availability = true;
  } catch (err) {
    console.warn(
      `[tests] PostgreSQL not reachable — integration suites will be skipped.\n` +
        `        Reason: ${err.message}\n` +
        `        Configure apps/backend/.env (DATABASE_URL) to run them.`,
    );
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
  return availability;
}

/** Drops the scratch schema (best effort). */
export async function teardownTestDatabase() {
  if (availability !== true) return;
  try {
    const pool = await adminPool();
    await pool.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await pool.end();
  } catch {
    /* best effort */
  }
}
