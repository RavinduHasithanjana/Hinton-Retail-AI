#!/usr/bin/env node
/**
 * Development seed — W L PERERA HARDWARE STORES pilot data.
 *
 * Idempotent: safe to re-run; re-syncs the permission catalog and reports
 * drift. Realistic but clearly-labeled development credentials are printed
 * at the end. Never run against production (guard: refuses NODE_ENV=production).
 *
 * What gets seeded:
 * - The full permission catalog from @hinton/shared-types (code = source of truth)
 * - 8 system default roles with their default permission grants
 * - W L PERERA HARDWARE STORES organization + 2 branches + warehouses
 * - Owner, branch manager and cashier users (argon2id passwords + cashier PIN)
 * - A registered POS terminal device for PIN login
 */
import argon2 from '@node-rs/argon2';
import { PERMISSIONS, DEFAULT_ROLE_DEFINITIONS } from '@hinton/shared-types';
import { getConfig } from '../../config/env.js';
import { getPool, closePool } from '../pool.js';

const ARGON2_OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

const ORG = {
  name: 'W L PERERA HARDWARE STORES',
  legalName: 'W L Perera Hardware Stores (Private) Limited',
  slug: 'wl-perera',
  registrationNo: 'PV-88214',
  taxNumber: 'SVAT-114098223-7000',
  phone: '+94 11 234 5678',
  email: 'info@wlperera.lk',
  address: 'No. 142, Galle Road, Panadura, Sri Lanka',
};

const BRANCHES = [
  { code: 'PDR', name: 'Panadura Main Branch', phone: '+94 11 234 5678', address: 'No. 142, Galle Road, Panadura' },
  { code: 'HTH', name: 'Horana Branch', phone: '+94 34 226 1234', address: 'No. 61, High Level Road, Horana' },
];

const USERS = [
  {
    email: 'owner@wlperera.lk',
    fullName: 'W L Perera',
    phone: '+94 77 234 5678',
    password: 'HintonOwner2026!',
    roleKey: 'business_owner',
    branchId: null,
  },
  {
    email: 'manager.pdr@wlperera.lk',
    fullName: 'Nimal Fernando',
    phone: '+94 71 345 6789',
    password: 'HintonManager2026!',
    roleKey: 'branch_manager',
    branchId: 0, // index into BRANCHES
  },
  {
    email: 'cashier.pdr@wlperera.lk',
    fullName: 'Kumari Silva',
    phone: '+94 76 456 7890',
    password: 'HintonCashier2026!',
    pin: '4913',
    roleKey: 'cashier',
    branchId: 0,
  },
  {
    email: 'counter@wlperera.lk',
    fullName: 'Panadura Counter Staff',
    phone: '+94 76 555 0100',
    password: 'Counter2026!',
    pin: '1234',
    roleKey: 'cashier',
    branchId: 0,
  },
];

const DEVICE = {
  name: 'Panadura Counter Terminal',
  deviceKind: 'pos_terminal',
  deviceKey: 'wlperera-pos-terminal-01',
  branchId: 0,
  appVersion: '0.1.0',
};

async function seed() {
  const config = getConfig(true);
  if (config.isProduction) {
    console.error('Refusing to seed: NODE_ENV=production. Never seed production databases.');
    process.exit(1);
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // ---- 1. Permission catalog (code is the source of truth) ----
    const catalogRes = await client.query(
      `INSERT INTO permissions (key)
       SELECT x FROM unnest($1::text[]) AS x
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [[...PERMISSIONS]],
    );
    const staleRes = await client.query(
      `DELETE FROM permissions WHERE key <> ALL ($1::text[]) RETURNING key`,
      [[...PERMISSIONS]],
    );
    if (staleRes.rows.length > 0) {
      console.warn(
        `removed stale permissions from catalog: ${staleRes.rows.map((r) => r.key).join(', ')}`,
      );
    }
    console.log(`permission catalog: ${catalogRes.rows.length} new, ${PERMISSIONS.length} total`);

    // ---- 2. System default roles + grants ----
    for (const def of DEFAULT_ROLE_DEFINITIONS) {
      const roleRes = await client.query(
        `INSERT INTO roles (organization_id, key, name, description, is_system)
         VALUES (NULL, $1, $2, $3, true)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [def.key, def.name, def.description],
      );
      let roleId;
      if (roleRes.rows[0]) {
        roleId = roleRes.rows[0].id;
        console.log(`role created: ${def.name} (${def.permissions.length} permissions)`);
      } else {
        // System roles exist: refresh names/descriptions, keep grants managed below.
        const existing = await client.query(
          `UPDATE roles SET name = $2, description = $3
            WHERE organization_id IS NULL AND key = $1
           RETURNING id`,
          [def.key, def.name, def.description],
        );
        roleId = existing.rows[0].id;
      }
      await client.query(`DELETE FROM role_permissions WHERE role_id = $1`, [roleId]);
      await client.query(
        `INSERT INTO role_permissions (role_id, permission_key)
         SELECT $1, x FROM unnest($2::text[]) AS x`,
        [roleId, [...def.permissions]],
      );
    }

    // ---- 3. Organization + branches + warehouses ----
    const orgRes = await client.query(
      `INSERT INTO organizations
         (name, legal_name, slug, registration_no, tax_number, phone, email, address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [ORG.name, ORG.legalName, ORG.slug, ORG.registrationNo, ORG.taxNumber,
       ORG.phone, ORG.email, ORG.address],
    );

    let orgId;
    if (orgRes.rows[0]) {
      orgId = orgRes.rows[0].id;
      console.log(`organization created: ${ORG.name} (slug: ${ORG.slug})`);
    } else {
      const existing = await client.query(
        `SELECT id FROM organizations WHERE lower(slug) = lower($1)`,
        [ORG.slug],
      );
      orgId = existing.rows[0].id;
      console.log('organization already present — refreshing users/roles only');
    }

    // Everything below touches RLS-protected tenant tables: scope this
    // seed transaction to the organization (transaction-local, like the app).
    await client.query(`SELECT set_config('app.current_tenant', $1, true)`, [orgId]);

    const branchIds = [];
    for (const b of BRANCHES) {
      const res = await client.query(
        `INSERT INTO branches (organization_id, code, name, phone, address)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (organization_id, code) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [orgId, b.code, b.name, b.phone, b.address],
      );
      branchIds.push(res.rows[0].id);
      await client.query(
        `INSERT INTO warehouses (organization_id, branch_id, code, name)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (organization_id, code) DO NOTHING`,
        [orgId, res.rows[0].id, `${b.code}-WH`, `${b.name} Main Warehouse`],
      );
    }
    console.log(`branches: ${branchIds.length} ensured`);

    // ---- 4. Users with role grants ----
    const roleByKey = await client.query(
      `SELECT id, key FROM roles WHERE organization_id IS NULL`,
    );
    const roleMap = new Map(roleByKey.rows.map((r) => [r.key, r.id]));

    for (const u of USERS) {
      const branchId = u.branchId === null ? null : branchIds[u.branchId];
      const passwordHash = u.password
        ? await argon2.hash(u.password, ARGON2_OPTS)
        : null;
      const pinHash = u.pin ? await argon2.hash(u.pin, ARGON2_OPTS) : null;

      const userRes = await client.query(
        `INSERT INTO users (organization_id, email, full_name, phone, password_hash, pin_hash)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [orgId, u.email, u.fullName, u.phone, passwordHash, pinHash],
      );

      let userId;
      if (userRes.rows[0]) {
        userId = userRes.rows[0].id;
        console.log(`user created: ${u.fullName} <${u.email}> (${u.roleKey})`);
      } else {
        const existing = await client.query(
          `SELECT id FROM users WHERE organization_id = $1 AND lower(email) = lower($2)`,
          [orgId, u.email],
        );
        userId = existing.rows[0].id;
      }

      await client.query(
        `INSERT INTO user_role_branches (organization_id, user_id, role_id, branch_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [orgId, userId, roleMap.get(u.roleKey), branchId],
      );
    }

    // ---- 5. POS terminal device ----
    const managerRes = await client.query(
      `SELECT id FROM users WHERE organization_id = $1 AND lower(email) = lower($2)`,
      [orgId, 'cashier.pdr@wlperera.lk'],
    );
    await client.query(
      `INSERT INTO devices (organization_id, branch_id, device_key, name, device_kind,
                            app_version, registered_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT DO NOTHING`,
      [orgId, branchIds[DEVICE.branchId], DEVICE.deviceKey, DEVICE.name,
       DEVICE.deviceKind, DEVICE.appVersion, managerRes.rows[0]?.id ?? null],
    );
    console.log(`POS device registered: ${DEVICE.deviceKey}`);

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  console.log('\n--- Development credentials (DO NOT use in production) ---');
  console.log(`organization slug : ${ORG.slug}`);
  for (const u of USERS) {
    console.log(`${u.roleKey.padEnd(20)} ${u.email} / ${u.password}`);
  }
  console.log(`counter/cashier PINs (device ${DEVICE.deviceKey}):`);
  for (const u of USERS.filter((x) => x.pin)) {
    console.log(`  ${u.fullName} — PIN ${u.pin}`);
  }
  console.log('-----------------------------------------------------------');
}

seed()
  .then(() => closePool())
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('seed failed:', err.message);
    process.exit(1);
  });
