#!/usr/bin/env node
/**
 * Minimal, auditable migration runner.
 *
 * - Migrations are plain SQL files in src/database/migrations, named
 *   `NNNN_name.sql`, applied in filename order.
 * - The `-- +migrate down` marker separates the (single-step) rollback
 *   section; `down` reverts ONLY the last applied migration and is a
 *   developer convenience — production policy is forward-fix.
 * - Applied files are tracked with a sha256 checksum in the `migrations`
 *   table; a changed checksum for an already-applied file is an error.
 *
 * Usage:
 *   node src/database/migrate.js up      # apply all pending
 *   node src/database/migrate.js down    # revert the last applied
 *   HINTON_TARGET_DB=<name> ...          # override target database (tests)
 */

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { getConfig } from '../config/env.js';

const MIGRATIONS_TABLE = 'migrations';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, 'migrations');

/** @returns {import('pg').Pool} */
function poolFor() {
  const config = getConfig(true);
  const { postgres } = config;
  const database = process.env.HINTON_TARGET_DB || postgres.database;
  return new pg.Pool({
    host: postgres.host,
    port: postgres.port,
    database,
    user: postgres.user,
    password: postgres.password,
    ssl: postgres.ssl ? { rejectUnauthorized: postgres.sslRejectUnauthorized } : undefined,
    max: 2,
  });
}

async function listMigrations() {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => /^\d{4}_.*\.sql$/.test(f));
  files.sort();
  return files;
}

/** Splits a migration file into its `up` and (optional) `down` sections. */
function splitSections(sql) {
  const marker = '-- +migrate down';
  const idx = sql.indexOf(marker);
  if (idx === -1) return { up: sql, down: null };
  return { up: sql.slice(0, idx), down: sql.slice(idx + marker.length) };
}

async function ensureMigrationsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function up(pool) {
  const files = await listMigrations();
  const client = await pool.connect();
  try {
    await ensureMigrationsTable(client);
    const applied = new Map(
      (await client.query(`SELECT name, checksum FROM ${MIGRATIONS_TABLE}`)).rows.map(
        (r) => [r.name, r.checksum],
      ),
    );

    for (const file of files) {
      const checksum = createHash('sha256')
        .update(await readFile(join(MIGRATIONS_DIR, file), 'utf8'))
        .digest('hex');

      if (applied.has(file)) {
        if (applied.get(file) !== checksum) {
          throw new Error(
            `Migration ${file} was already applied but the file changed since. ` +
              'Forward-fix by adding a new migration; never rewrite applied SQL.',
          );
        }
        continue;
      }

      const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8');
      const { up: upSql } = splitSections(sql);
      process.stdout.write(`applying ${file} ... `);
      await client.query('BEGIN');
      try {
        // Run outside RLS/multi-tenant constraints; migrations are DDL.
        await client.query(upSql);
        await client.query(
          `INSERT INTO ${MIGRATIONS_TABLE} (name, checksum) VALUES ($1, $2)`,
          [file, checksum],
        );
        await client.query('COMMIT');
        process.stdout.write('ok\n');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(`migration ${file} failed: ${err.message}`);
      }
    }
  } finally {
    client.release();
  }
}

async function down(pool) {
  const client = await pool.connect();
  try {
    await ensureMigrationsTable(client);
    const last = (
      await client.query(
        `SELECT name, checksum FROM ${MIGRATIONS_TABLE} ORDER BY name DESC LIMIT 1`,
      )
    ).rows[0];
    if (!last) {
      console.log('nothing to roll back');
      return;
    }
    const sql = await readFile(join(MIGRATIONS_DIR, last.name), 'utf8');
    const { down: downSql } = splitSections(sql);
    if (!downSql) {
      throw new Error(`migration ${last.name} has no '-- +migrate down' section`);
    }
    process.stdout.write(`reverting ${last.name} ... `);
    await client.query('BEGIN');
    try {
      await client.query(downSql);
      await client.query(`DELETE FROM ${MIGRATIONS_TABLE} WHERE name = $1`, [last.name]);
      await client.query('COMMIT');
      process.stdout.write('ok\n');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw new Error(`rollback of ${last.name} failed: ${err.message}`);
    }
  } finally {
    client.release();
  }
}

async function main() {
  const command = process.argv[2] ?? 'up';
  if (command !== 'up' && command !== 'down') {
    console.error('Usage: node migrate.js [up|down]');
    process.exit(1);
  }
  const pool = poolFor();
  try {
    // Connectivity preflight with a clear error.
    await pool.query('SELECT 1');
    if (command === 'up') await up(pool);
    else await down(pool);
  } catch (err) {
    console.error(`migrate ${command} failed:`, err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
