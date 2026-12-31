import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import {
  ensureTestDatabase,
  setupTestEnv,
  teardownTestDatabase,
} from '../helpers/setup.js';

setupTestEnv();

const dbAvailable = await ensureTestDatabase();
let app;
let pool;
let createApp;

beforeAll(async () => {
  if (!dbAvailable) return;
  ({ createApp } = await import('../../src/app.js'));
  const poolModule = await import('../../src/database/pool.js');
  pool = poolModule;
  app = createApp();
});

afterAll(async () => {
  if (pool?.getPool) await pool.closePool();
  await teardownTestDatabase();
});

const api = '/api/v1';
const PASSWORD = 'TestPass12345!';

/** Each test org gets a unique slug so suites never collide. */
function uniqueSlug(prefix) {
  return `${prefix}-${randomBytes(4).toString('hex')}`;
}

/** Registers a fresh organization and returns its owner's tokens. */
async function registerOrg() {
  const slug = uniqueSlug('org');
  const res = await request(app).post(`${api}/auth/register`).send({
    organizationName: `Test Org ${slug}`,
    slug,
    fullName: 'Owner Person',
    email: `owner@${slug}.test`,
    password: PASSWORD,
    branchName: 'Main Branch',
    branchCode: 'MAIN',
  });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { slug, tokens: res.body.data, email: `owner@${slug}.test` };
}

function authed(token) {
  return { Authorization: `Bearer ${token}` };
}

describe.skipIf(!dbAvailable)('authentication & session lifecycle (AC-P1.1–P1.8)', () => {
  let org;

  beforeEach(async () => {
    org = await registerOrg();
  });

  it('logs in with correct credentials and returns a token pair', async () => {
    const res = await request(app).post(`${api}/auth/login`).send({
      organizationSlug: org.slug,
      email: org.email,
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.body.data.refreshToken).toBeTruthy();
    expect(res.body.data.expiresIn).toBe(900);
    expect(res.body.data.user.email).toBe(org.email);
  });

  it('rejects wrong passwords with a generic 401 (no user enumeration)', async () => {
    const bad = await request(app).post(`${api}/auth/login`).send({
      organizationSlug: org.slug,
      email: org.email,
      password: 'WrongPassword99!',
    });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('UNAUTHENTICATED');
    // Generic message — identical for wrong password vs unknown user.
    const body = JSON.stringify(bad.body);
    expect(body).not.toMatch(/wrong password|invalid password|user not found|no such user/i);

    // Same error shape for a user that does not exist at all.
    const ghost = await request(app).post(`${api}/auth/login`).send({
      organizationSlug: org.slug,
      email: 'nobody@nowhere.test',
      password: 'Whatever123!',
    });
    expect(ghost.status).toBe(401);
    expect(ghost.body.error.message).toBe(bad.body.error.message);
  });

  it('rotates refresh tokens and detects replay of a rotated token (AC-P1.2)', async () => {
    const first = await request(app).post(`${api}/auth/refresh`).send({
      refreshToken: org.tokens.refreshToken,
    });
    expect(first.status).toBe(200);
    const rotated = first.body.data.refreshToken;
    expect(rotated).not.toBe(org.tokens.refreshToken);

    // Replaying the ORIGINAL token must revoke the whole session (theft detection).
    const replay = await request(app).post(`${api}/auth/refresh`).send({
      refreshToken: org.tokens.refreshToken,
    });
    expect(replay.status).toBe(401);

    // The rotated token is now dead too — the session was revoked.
    const afterReplay = await request(app).post(`${api}/auth/refresh`).send({
      refreshToken: rotated,
    });
    expect(afterReplay.status).toBe(401);
  });

  it('logout revokes the session; refresh fails afterwards (AC-P1.3)', async () => {
    const out = await request(app)
      .post(`${api}/auth/logout`)
      .set(authed(org.tokens.accessToken));
    expect(out.status).toBe(200);

    const meAfterLogout = await request(app)
      .get(`${api}/auth/me`)
      .set(authed(org.tokens.accessToken));
    expect(meAfterLogout.status).toBe(401);

    const refresh = await request(app).post(`${api}/auth/refresh`).send({
      refreshToken: org.tokens.refreshToken,
    });
    expect(refresh.status).toBe(401);
  });

  it('locks the account after 5 failed attempts, even with the right password (AC-P1.4)', async () => {
    for (let i = 0; i < 5; i++) {
      const attempt = await request(app).post(`${api}/auth/login`).send({
        organizationSlug: org.slug,
        email: org.email,
        password: 'WrongPassword99!',
      });
      expect(attempt.status).toBe(401);
    }
    const locked = await request(app).post(`${api}/auth/login`).send({
      organizationSlug: org.slug,
      email: org.email,
      password: PASSWORD, // correct password — still locked
    });
    expect(locked.status).toBe(423);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
    expect(locked.body.error.details[0].retryAfterMinutes).toBeGreaterThan(0);
  });

  it('GET /auth/me returns user, organization and effective permissions', async () => {
    const me = await request(app).get(`${api}/auth/me`).set(authed(org.tokens.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.data.user.email).toBe(org.email);
    expect(me.body.data.organization.slug).toBe(org.slug);
    // business_owner is granted every permission in the catalog
    expect(me.body.data.permissions.length).toBeGreaterThan(40);
    expect(me.body.data.user.roles[0].key).toBe('business_owner');
  });

  it('password change revokes other sessions (AC-P1.7)', async () => {
    // Second session for the same user.
    const second = await request(app).post(`${api}/auth/login`).send({
      organizationSlug: org.slug,
      email: org.email,
      password: PASSWORD,
    });
    expect(second.status).toBe(200);

    const change = await request(app)
      .post(`${api}/auth/password/change`)
      .set(authed(org.tokens.accessToken))
      .send({ currentPassword: PASSWORD, newPassword: 'NewPassword67890!' });
    expect(change.status).toBe(200);

    const oldSession = await request(app)
      .get(`${api}/auth/me`)
      .set(authed(second.body.data.accessToken));
    expect(oldSession.status).toBe(401);

    // New password works.
    const relogin = await request(app).post(`${api}/auth/login`).send({
      organizationSlug: org.slug,
      email: org.email,
      password: 'NewPassword67890!',
    });
    expect(relogin.status).toBe(200);
  });

  it('lists and revokes individual sessions (AC-P1.21)', async () => {
    const second = await request(app).post(`${api}/auth/login`).send({
      organizationSlug: org.slug,
      email: org.email,
      password: PASSWORD,
    });
    const sessions = await request(app)
      .get(`${api}/auth/sessions`)
      .set(authed(org.tokens.accessToken));
    expect(sessions.status).toBe(200);
    expect(sessions.body.data.length).toBe(2);
    expect(sessions.body.data.filter((s) => s.isCurrent).length).toBe(1);

    const otherSessionId = sessions.body.data.find((s) => !s.isCurrent).id;
    const revoke = await request(app)
      .delete(`${api}/auth/sessions/${otherSessionId}`)
      .set(authed(org.tokens.accessToken));
    expect(revoke.status).toBe(200);

    const dead = await request(app)
      .get(`${api}/auth/me`)
      .set(authed(second.body.data.accessToken));
    expect(dead.status).toBe(401);
  });

  it('password reset token is single-use and revokes sessions (AC-P1.7)', async () => {
    const forgot = await request(app).post(`${api}/auth/password/forgot`).send({
      organizationSlug: org.slug,
      email: org.email,
    });
    expect(forgot.status).toBe(200);
    const { resetToken } = forgot.body.data;

    const reset = await request(app).post(`${api}/auth/password/reset`).send({
      token: resetToken,
      newPassword: 'ResetPassword45678!',
    });
    expect(reset.status).toBe(200);

    // Token cannot be reused.
    const reuse = await request(app).post(`${api}/auth/password/reset`).send({
      token: resetToken,
      newPassword: 'AnotherPassword999!',
    });
    expect(reuse.status).toBe(401);

    // Old sessions are dead; the new password works.
    const me = await request(app).get(`${api}/auth/me`).set(authed(org.tokens.accessToken));
    expect(me.status).toBe(401);
    const relogin = await request(app).post(`${api}/auth/login`).send({
      organizationSlug: org.slug,
      email: org.email,
      password: 'ResetPassword45678!',
    });
    expect(relogin.status).toBe(200);
  });

  it('registers organizations atomically: duplicate slug is 409 and nothing is created', async () => {
    const dup = await request(app).post(`${api}/auth/register`).send({
      organizationName: 'Duplicate Org',
      slug: org.slug, // existing
      fullName: 'Someone Else',
      email: `x@${uniqueSlug('x')}.test`,
      password: PASSWORD,
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CONFLICT');
  });

  it('writes audit entries for auth events (AC-P1.8)', async () => {
    const logs = await request(app)
      .get(`${api}/audit-logs`)
      .query({ action: 'auth.login' })
      .set(authed(org.tokens.accessToken));
    expect(logs.status).toBe(200);
    expect(logs.body.data.length).toBeGreaterThanOrEqual(1);
    expect(logs.body.data.every((l) => l.organizationId === org.tokens.user.organizationId)).toBe(true);
  });
});

describe.skipIf(!dbAvailable)('tenant isolation (AC-P1.10, P1.11)', () => {
  it('a user of org A cannot see or address org B resources', async () => {
    const orgA = await registerOrg();
    const orgB = await registerOrg();

    // Create a branch in B.
    const branchB = await request(app)
      .post(`${api}/branches`)
      .set(authed(orgB.tokens.accessToken))
      .send({ code: 'BB1', name: 'Branch B One' });
    expect(branchB.status).toBe(201);
    const branchBId = branchB.body.data.id;

    // A's owner requests B's branch by id → 404 (not 403; no probing).
    const cross = await request(app)
      .get(`${api}/branches/${branchBId}`)
      .set(authed(orgA.tokens.accessToken));
    expect(cross.status).toBe(404);

    // A's branch list never contains B's branch.
    const listA = await request(app).get(`${api}/branches`).set(authed(orgA.tokens.accessToken));
    expect(listA.status).toBe(200);
    expect(listA.body.data.map((b) => b.id)).not.toContain(branchBId);

    // A cannot modify B's branch either.
    const patch = await request(app)
      .patch(`${api}/branches/${branchBId}`)
      .set(authed(orgA.tokens.accessToken))
      .send({ name: 'Hacked' });
    expect(patch.status).toBe(404);

    // A cannot revoke B's session.
    const sessionsB = await request(app)
      .get(`${api}/auth/sessions`)
      .set(authed(orgB.tokens.accessToken));
    const sessionBId = sessionsB.body.data.find((s) => s.isCurrent).id;
    const revokeCross = await request(app)
      .delete(`${api}/auth/sessions/${sessionBId}`)
      .set(authed(orgA.tokens.accessToken));
    expect(revokeCross.status).toBe(404);

    // A's audit list contains only org A rows.
    const logsA = await request(app)
      .get(`${api}/audit-logs`)
      .set(authed(orgA.tokens.accessToken));
    expect(logsA.body.data.every((l) => l.organizationId === orgA.tokens.user.organizationId)).toBe(true);
  });

  it('row-level security blocks cross-tenant reads without the tenant GUC (AC-P1.11)', async () => {
    const orgA = await registerOrg();
    const orgB = await registerOrg();
    await request(app)
      .post(`${api}/branches`)
      .set(authed(orgB.tokens.accessToken))
      .send({ code: 'RLS1', name: 'B Branch' });

    // Some managed providers connect with a role that has BYPASSRLS (e.g.
    // Supabase `postgres`); RLS cannot be verified through such a role.
    const roleCheck = await pool.query(
      { organizationId: null, userId: null },
      `SELECT rolbypassrls AS bypass, rolsuper AS is_super
         FROM pg_roles WHERE rolname = current_user`,
    );
    const bypasses = roleCheck.rows[0].bypass || roleCheck.rows[0].is_super;
    if (bypasses) {
      console.warn(
        '[tests] connection role has BYPASSRLS/SUPERUSER — skipping the direct RLS check ' +
          '(application-level isolation is still verified above).',
      );
    } else {
      // RLS verification under the session-GUC pool contract: pooled
      // connections may carry a stale tenant setting, so this test drives
      // the GUC EXPLICITLY on a dedicated connection.
      const pgPool = pool.getPool();
      const client = await pgPool.connect();
      try {
        // Empty tenant setting → NULLIF → NULL → no tenant rows visible.
        await client.query(`SELECT set_config('app.current_tenant', '', false)`);
        const noTenant = await client.query(`SELECT count(*)::int AS n FROM branches`);
        expect(noTenant.rows[0].n).toBe(0);

        // Org A's GUC → exactly A's rows, never B's.
        await client.query(`SELECT set_config('app.current_tenant', $1, false)`, [
          orgA.tokens.user.organizationId,
        ]);
        const withA = await client.query(`SELECT organization_id FROM branches`);
        expect(withA.rows.length).toBe(1);
        expect(withA.rows[0].organization_id).toBe(orgA.tokens.user.organizationId);

        // Org B's GUC → only B's rows (its own + the one created above).
        await client.query(`SELECT set_config('app.current_tenant', $1, false)`, [
          orgB.tokens.user.organizationId,
        ]);
        const withB = await client.query(`SELECT organization_id FROM branches`);
        expect(withB.rows.length).toBeGreaterThanOrEqual(1);
        expect(
          withB.rows.every((r) => r.organization_id === orgB.tokens.user.organizationId),
        ).toBe(true);
      } finally {
        // Never leak a tenant GUC back into the pool.
        await client.query(`SELECT set_config('app.current_tenant', '', false)`);
        client.release();
      }
    }
  });
});

describe.skipIf(!dbAvailable)('RBAC enforcement (AC-P1.6, P1.12–P1.14)', () => {
  it('cashier role: can read products, cannot manage users or see audit', async () => {
    const org = await registerOrg();
    const owner = org.tokens.accessToken;

    // Roles list comes from the system defaults.
    const roles = await request(app).get(`${api}/roles`).set(authed(owner));
    expect(roles.status).toBe(200);
    const cashierRole = roles.body.data.find((r) => r.key === 'cashier');
    expect(cashierRole).toBeTruthy();

    // Owner creates a cashier user with a PIN.
    const created = await request(app)
      .post(`${api}/users`)
      .set(authed(owner))
      .send({
        email: `cashier@${org.slug}.test`,
        fullName: 'Counter Cashier',
        password: 'CashierPass1234!',
        pin: '4826',
        roles: [{ roleId: cashierRole.id }],
      });
    expect(created.status).toBe(201);
    const cashierId = created.body.data.id;

    // Cashier logs in with the password.
    const login = await request(app).post(`${api}/auth/login`).send({
      organizationSlug: org.slug,
      email: `cashier@${org.slug}.test`,
      password: 'CashierPass1234!',
    });
    expect(login.status).toBe(200);
    const cashierToken = login.body.data.accessToken;

    // Permission gate: users list → 403.
    const users = await request(app).get(`${api}/users`).set(authed(cashierToken));
    expect(users.status).toBe(403);
    expect(users.body.error.code).toBe('FORBIDDEN');

    // Audit → 403 (cashier lacks audit.read).
    const audit = await request(app).get(`${api}/audit-logs`).set(authed(cashierToken));
    expect(audit.status).toBe(403);

    // Branches: cashiers hold branches.read (POS needs the branch list) —
    // GET is allowed; creating a branch still requires branches.manage.
    const branchesRead = await request(app).get(`${api}/branches`).set(authed(cashierToken));
    expect(branchesRead.status).toBe(200);
    const branchCreate = await request(app)
      .post(`${api}/branches`)
      .set(authed(cashierToken))
      .send({ code: 'CSH1', name: 'Cashier Branch' });
    expect(branchCreate.status).toBe(403);

    // Effective permissions in /auth/me reflect the counter/cashier role:
    // POS billing, sales, customers & stock changes allowed; costs, financials & admin blocked.
    const me = await request(app).get(`${api}/auth/me`).set(authed(cashierToken));
    expect(me.status).toBe(200);
    expect(me.body.data.permissions).toContain('sales.write');
    expect(me.body.data.permissions).toContain('branches.read');
    expect(me.body.data.permissions).toContain('customers.manage');
    expect(me.body.data.permissions).toContain('inventory.adjust');
    expect(me.body.data.permissions).toContain('inventory.transfer');
    expect(me.body.data.permissions).not.toContain('users.read');
    expect(me.body.data.permissions).not.toContain('products.cost.view');
    expect(me.body.data.permissions).not.toContain('reports.financial.view');
    expect(me.body.data.permissions).not.toContain('accounting.read');
    expect(me.body.data.permissions).not.toContain('purchases.read');
    expect(cashierId).toBeTruthy();
  });

  it('PIN login on a registered POS terminal yields a branch-bound cashier session', async () => {
    const org = await registerOrg();
    const owner = org.tokens.accessToken;

    const roles = await request(app).get(`${api}/roles`).set(authed(owner));
    const cashierRole = roles.body.data.find((r) => r.key === 'cashier');

    const cashier = await request(app)
      .post(`${api}/users`)
      .set(authed(owner))
      .send({
        email: `pinuser@${org.slug}.test`,
        fullName: 'PIN Cashier',
        pin: '5152',
        roles: [{ roleId: cashierRole.id }],
      });
    expect(cashier.status).toBe(201);

    const branches = await request(app).get(`${api}/branches`).set(authed(owner));
    const branchId = branches.body.data[0].id;

    const device = await request(app)
      .post(`${api}/devices`)
      .set(authed(owner))
      .send({
        name: 'Test Terminal',
        deviceKind: 'pos_terminal',
        deviceKey: `term-${org.slug}-01`,
        branchId,
        appVersion: 'test',
      });
    expect(device.status).toBe(201);

    const pinLogin = await request(app).post(`${api}/auth/pin/login`).send({
      deviceKey: `term-${org.slug}-01`,
      pin: '5152',
    });
    expect(pinLogin.status).toBe(200);
    expect(pinLogin.body.data.user.id).toBe(cashier.body.data.id);

    const me = await request(app).get(`${api}/auth/me`).set(authed(pinLogin.body.data.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.data.branch.id).toBe(branchId);

    // Wrong PIN → 401.
    const wrongPin = await request(app).post(`${api}/auth/pin/login`).send({
      deviceKey: `term-${org.slug}-01`,
      pin: '0000',
    });
    expect(wrongPin.status).toBe(401);

    // Unknown device → 401.
    const unknownDevice = await request(app).post(`${api}/auth/pin/login`).send({
      deviceKey: 'no-such-device-key',
      pin: '5152',
    });
    expect(unknownDevice.status).toBe(401);
  });

  it('branch-scoped role grants do not leak across branches (AC-P1.12)', async () => {
    const org = await registerOrg();
    const owner = org.tokens.accessToken;

    const roles = await request(app).get(`${api}/roles`).set(authed(owner));
    const managerRole = roles.body.data.find((r) => r.key === 'branch_manager');

    const user = await request(app)
      .post(`${api}/users`)
      .set(authed(owner))
      .send({
        email: `mgr@${org.slug}.test`,
        fullName: 'Branch Manager A',
        password: 'ManagerPass1234!',
      });
    expect(user.status).toBe(201);

    // Create a second branch.
    const branchB = await request(app)
      .post(`${api}/branches`)
      .set(authed(owner))
      .send({ code: 'B2', name: 'Second Branch' });
    expect(branchB.status).toBe(201);

    // Grant manager role scoped to the FIRST branch only.
    const branches = await request(app).get(`${api}/branches`).set(authed(owner));
    const firstBranch = branches.body.data.find((b) => b.code === 'MAIN');
    const grant = await request(app)
      .post(`${api}/users/${user.body.data.id}/roles`)
      .set(authed(owner))
      .send({ roleId: managerRole.id, branchId: firstBranch.id });
    expect(grant.status).toBe(200);

    // Manager can list branches generally (roles grant, request not
    // branch-targeted)…
    const login = await request(app).post(`${api}/auth/login`).send({
      organizationSlug: org.slug,
      email: `mgr@${org.slug}.test`,
      password: 'ManagerPass1234!',
    });
    expect(login.status).toBe(200);
    const mgrToken = login.body.data.accessToken;

    const inOwnBranch = await request(app)
      .get(`${api}/branches`)
      .set(authed(mgrToken))
      .set('X-Branch-Id', firstBranch.id);
    expect(inOwnBranch.status).toBe(200);

    // ...but a branch-targeted request for branch B, where the manager holds
    // no grant, is denied by the branch-scope check.
    const inOtherBranch = await request(app)
      .get(`${api}/branches`)
      .set(authed(mgrToken))
      .set('X-Branch-Id', branchB.body.data.id);
    expect(inOtherBranch.status).toBe(403);
  });
});
