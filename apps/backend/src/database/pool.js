import pg from 'pg';
import { getConfig } from '../config/env.js';

const { Pool } = pg;

/**
 * Database access layer.
 *
 * Tenancy model (see docs/architecture.md §4):
 * - Tenant-scoped queries run with `app.current_tenant` / `app.current_user`
 *   set via `set_config(..., false)` (SESSION scope) immediately before the
 *   statement ON THE SAME connection. Session scope costs ONE round trip
 *   (instead of the BEGIN/SET/stmt/COMMIT transaction wrapper = 3-4 round
 *   trips) — critical over WAN links (~250ms RTT).
 * - GUC lifecycle safety: the setting persists on the pooled connection
 *   after release, but every tenant query re-sets it before use, and
 *   `systemQuery`/`systemTx` must ONLY touch RLS-exempt tables (users,
 *   sessions, devices, password_resets, organizations, roles, permissions).
 *   NEVER call systemQuery on an RLS-protected table — a stale tenant GUC
 *   could expose another tenant's rows.
 * - Row-level security on tenant tables compares `organization_id` to
 *   `NULLIF(current_setting('app.current_tenant', true), '')::uuid`.
 * - `tx()` keeps an explicit transaction (BEGIN/SET local/…/COMMIT) for
 *   multi-statement units of work like billing.
 */

/** @typedef {{ organizationId: string|null, userId?: string|null }} DbContext */

/** Context with no tenant — migrations, seeds and exempt-table lookups.
 * @type {DbContext} */
export const SYSTEM_CONTEXT = { organizationId: null };

/** @type {import('pg').Pool|null} */
let pool = null;

export function getPool() {
  if (pool) return pool;
  const { postgres } = getConfig();
  const poolOptions = {
    host: postgres.host,
    port: postgres.port,
    database: postgres.database,
    user: postgres.user,
    password: postgres.password,
    ssl: postgres.ssl ? { rejectUnauthorized: postgres.sslRejectUnauthorized } : undefined,
    max: 20,
    // WAN-friendly: reconnects cost ~2s (TCP+SSL); keep idle connections warm.
    idleTimeoutMillis: 300_000,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  };
  // Tests run inside an isolated schema: PGOPTIONS carries the search_path.
  // pg's `options` field is a postgres command-line switch — it must keep
  // the `-c` prefix (e.g. "-c search_path=hinton_test,public").
  if (process.env.PGOPTIONS) {
    const raw = process.env.PGOPTIONS.trim();
    poolOptions.options = raw.startsWith('-c') ? raw : `-c ${raw}`;
  }
  pool = new Pool(poolOptions);
  pool.on('error', (err) => {
    // Prevents unhandled pool-level errors from killing the process.
    console.error('pg pool idle error', err.message);
  });
  return pool;
}

/**
 * Sets the tenant/user GUCs (session scope) on a client. Both settings go
 * in ONE statement — one round trip.
 */
async function setContext(client, ctx) {
  if (ctx.organizationId) {
    await client.query(
      `SELECT set_config('app.current_tenant', $1, false),
              set_config('app.current_user', $2, false)`,
      [ctx.organizationId, ctx.userId ?? ''],
    );
  } else if (ctx.userId) {
    await client.query(`SELECT set_config('app.current_user', $1, false)`, [ctx.userId]);
  }
}

/**
 * Tenant-scoped single statement. Two round trips when a tenant is set
 * (GUC + statement), one otherwise.
 */
export async function query(ctx, text, values = []) {
  const client = await getPool().connect();
  try {
    if (ctx.organizationId) await setContext(client, ctx);
    return await client.query(text, values);
  } finally {
    client.release();
  }
}

/**
 * Tenant-scoped transaction. `fn` receives a client; every statement in it
 * runs with the same RLS context. Rejections roll back everything.
 *
 * @template T
 * @param {DbContext} ctx
 * @param {(client: TenantClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function tx(ctx, fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    // Transaction-local GUC: overrides any stale session value for this tx
    // and evaporates on COMMIT/ROLLBACK.
    if (ctx.organizationId) {
      await client.query(
        `SELECT set_config('app.current_tenant', $1, true),
                set_config('app.current_user', $2, true)`,
        [ctx.organizationId, ctx.userId ?? ''],
      );
    } else if (ctx.userId) {
      await client.query(`SELECT set_config('app.current_user', $1, true)`, [ctx.userId]);
    }
    const result = await fn(wrapTenantClient(client));
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * @typedef {Object} TenantClient
 * @property {(text: string, values?: unknown[]) => Promise<import('pg').QueryResult>} query
 * @property {(organizationId: string, userId?: string|null) => Promise<void>} setTenant
 */

/** @param {import('pg').PoolClient} client @returns {TenantClient} */
function wrapTenantClient(client) {
  return {
    async query(text, values = []) {
      return client.query(text, values);
    },
    async setTenant(organizationId, userId = null) {
      await client.query(
        `SELECT set_config('app.current_tenant', $1, true),
                set_config('app.current_user', $2, true)`,
        [organizationId, userId ?? ''],
      );
    },
  };
}

/**
 * System transaction WITHOUT the tenant GUC — migrations and exempt-table
 * multi-step flows only.
 * @template T
 * @param {(client: TenantClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function systemTx(fn) {
  return tx(SYSTEM_CONTEXT, fn);
}

/**
 * Single statement outside any tenant context — RLS-EXEMPT tables only.
 * A stale tenant GUC may be present on the pooled connection; it is
 * irrelevant for exempt tables (see the header contract).
 */
export async function systemQuery(text, values = []) {
  const client = await getPool().connect();
  try {
    return await client.query(text, values);
  } finally {
    client.release();
  }
}

export async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
