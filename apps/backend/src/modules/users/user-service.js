import argon2 from '@node-rs/argon2';
import { PERMISSIONS } from '@hinton/shared-types';
import { conflict, forbidden, notFound, validationFailed } from '../../utils/errors.js';
import { invalidateAuthUser } from '../../middlewares/auth.js';
import { recordAudit } from '../audit/audit-service.js';
import { RoleRepository, UserRepository } from './user-repository.js';

const ARGON2_OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

export class UserService {
  constructor({ users = new UserRepository(), roles = new RoleRepository() } = {}) {
    this.users = users;
    this.roles = roles;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async list({ auth, page, pageSize, search }) {
    const ctx = this.#ctx(auth);
    return this.users.list(ctx, { page, pageSize, search });
  }

  async get({ auth, userId }) {
    const ctx = this.#ctx(auth);
    const user = await this.users.findById(ctx, userId);
    if (!user) throw notFound('User not found');
    const roles = await this.users.listRoleGrants(ctx, userId);
    return { ...user, roles };
  }

  async create({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    if (await this.users.findByEmail(ctx, input.email)) {
      throw conflict('A user with this email already exists');
    }
    // At least one of password / PIN must be provided for the user to sign in.
    if (!input.password && !input.pin) {
      throw validationFailed([{ path: 'password', message: 'Provide a password or a PIN' }]);
    }

    const passwordHash = input.password
      ? await argon2.hash(input.password, ARGON2_OPTS)
      : null;
    const pinHash = input.pin ? await argon2.hash(input.pin, ARGON2_OPTS) : null;

    const user = await this.users.create(ctx, {
      email: input.email,
      fullName: input.fullName,
      phone: input.phone ?? null,
      passwordHash,
      pinHash,
      mustChangePassword: input.mustChangePassword,
    });

    for (const grant of input.roles) {
      const role = await this.roles.findById(ctx, grant.roleId);
      if (!role) throw validationFailed([{ path: 'roles', message: 'Unknown role' }]);
      await this.users.grantRole(ctx, {
        userId: user.id,
        roleId: grant.roleId,
        branchId: grant.branchId ?? null,
      });
    }

    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'user.created',
      entityType: 'user',
      entityId: user.id,
      requestId,
      ip,
      after: { email: user.email, fullName: user.fullName },
    });
    return this.get({ auth, userId: user.id });
  }

  async update({ auth, userId, patch, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const before = await this.users.findById(ctx, userId);
    if (!before) throw notFound('User not found');
    const updated = await this.users.update(ctx, userId, patch);
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'user.updated',
      entityType: 'user',
      entityId: userId,
      requestId,
      ip,
      before: { fullName: before.full_name, isActive: before.is_active },
      after: { fullName: updated.full_name, isActive: updated.is_active },
    });
    return { ...updated, roles: await this.users.listRoleGrants(ctx, userId) };
  }

  async deactivate({ auth, userId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const user = await this.users.findById(ctx, userId);
    if (!user) throw notFound('User not found');
    if (user.id === auth.userId) throw conflict('You cannot deactivate your own account');
    await this.users.update(ctx, userId, { is_active: false });
    await this.users.revokeUserSessions(userId, 'user_deactivated');
    invalidateAuthUser(userId);
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'user.deactivated',
      entityType: 'user',
      entityId: userId,
      requestId,
      ip,
    });
    return { deactivated: true };
  }

  async unlock({ auth, userId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const user = await this.users.findById(ctx, userId);
    if (!user) throw notFound('User not found');
    await this.users.clearLockout(ctx, userId);
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'user.unlocked',
      entityType: 'user',
      entityId: userId,
      requestId,
      ip,
    });
    return { unlocked: true };
  }

  async setPassword({ auth, userId, newPassword, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const user = await this.users.findById(ctx, userId);
    if (!user) throw notFound('User not found');
    await this.users.setPasswordHash(ctx, userId, await argon2.hash(newPassword, ARGON2_OPTS));
    await this.users.revokeUserSessions(userId, 'password_set_by_admin');
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'user.password_set',
      entityType: 'user',
      entityId: userId,
      requestId,
      ip,
    });
    return { set: true };
  }

  async setPin({ auth, userId, pin, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const user = await this.users.findById(ctx, userId);
    if (!user) throw notFound('User not found');
    await this.users.setPinHash(ctx, userId, await argon2.hash(pin, ARGON2_OPTS));
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'user.pin_set',
      entityType: 'user',
      entityId: userId,
      requestId,
      ip,
    });
    return { set: true };
  }

  async grantRole({ auth, userId, roleId, branchId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const user = await this.users.findById(ctx, userId);
    if (!user) throw notFound('User not found');
    const role = await this.roles.findById(ctx, roleId);
    if (!role) throw notFound('Role not found');
    await this.users.grantRole(ctx, { userId, roleId, branchId: branchId ?? null });
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'user.role_granted',
      entityType: 'user',
      entityId: userId,
      requestId,
      ip,
      after: { roleId, branchId: branchId ?? null },
    });
    invalidateAuthUser(userId);
    return { granted: true };
  }

  async revokeRole({ auth, userId, roleId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const revoked = await this.users.revokeRole(ctx, { userId, roleId });
    if (!revoked) throw notFound('Role grant not found');
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'user.role_revoked',
      entityType: 'user',
      entityId: userId,
      requestId,
      ip,
      after: { roleId },
    });
    invalidateAuthUser(userId);
    return { revoked: true };
  }
}

export class RoleService {
  constructor({ roles = new RoleRepository() } = {}) {
    this.roles = roles;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async list({ auth }) {
    return this.roles.list(this.#ctx(auth));
  }

  async get({ auth, roleId }) {
    const ctx = this.#ctx(auth);
    const role = await this.roles.findById(ctx, roleId);
    if (!role) throw notFound('Role not found');
    const permissions = await this.roles.permissionsFor(ctx, roleId);
    return { ...role, permissions };
  }

  async create({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const valid = new Set(PERMISSIONS);
    const unknown = input.permissions.filter((p) => !valid.has(p));
    if (unknown.length > 0) {
      throw validationFailed([
        { path: 'permissions', message: `Unknown permissions: ${unknown.join(', ')}` },
      ]);
    }
    let role;
    try {
      role = await this.roles.create(ctx, input);
    } catch (err) {
      if (err && err.code === '23505') throw conflict('Role key already exists');
      throw err;
    }
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'role.created',
      entityType: 'role',
      entityId: role.id,
      requestId,
      ip,
      after: { key: role.key, permissionCount: input.permissions.length },
    });
    return { ...role, permissions: input.permissions };
  }

  async updatePermissions({ auth, roleId, permissions, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const role = await this.roles.findById(ctx, roleId);
    if (!role) throw notFound('Role not found');
    // System default roles are shared across tenants: never editable.
    if (role.is_system) throw forbidden('System roles cannot be modified');
    const valid = new Set(PERMISSIONS);
    const unknown = permissions.filter((p) => !valid.has(p));
    if (unknown.length > 0) {
      throw validationFailed([
        { path: 'permissions', message: `Unknown permissions: ${unknown.join(', ')}` },
      ]);
    }
    await this.roles.replacePermissions(ctx, roleId, permissions);
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'role.permissions_updated',
      entityType: 'role',
      entityId: roleId,
      requestId,
      ip,
      after: { permissionCount: permissions.length },
    });
    return { ...role, permissions };
  }

  async listPermissions() {
    return this.roles.listPermissions();
  }
}
