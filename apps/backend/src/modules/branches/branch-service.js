import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import { BranchRepository } from './branch-repository.js';

export class BranchService {
  constructor({ repository = new BranchRepository() } = {}) {
    this.repo = repository;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async list({ auth, search }) {
    return this.repo.list(this.#ctx(auth), { search });
  }

  async get({ auth, branchId }) {
    const branch = await this.repo.findById(this.#ctx(auth), branchId);
    if (!branch) throw notFound('Branch not found');
    return branch;
  }

  async create({ auth, input, requestId, ip }) {
    let branch;
    try {
      branch = await this.repo.create(this.#ctx(auth), input);
    } catch (err) {
      if (err && err.code === '23505') throw conflict('Branch code already exists');
      throw err;
    }
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'branch.created',
      entityType: 'branch',
      entityId: branch.id,
      requestId,
      ip,
      after: { code: branch.code, name: branch.name },
    });
    return branch;
  }

  async update({ auth, branchId, patch, requestId, ip }) {
    const before = await this.repo.findById(this.#ctx(auth), branchId);
    if (!before) throw notFound('Branch not found');
    const updated = await this.repo.update(this.#ctx(auth), branchId, patch);
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'branch.updated',
      entityType: 'branch',
      entityId: branchId,
      requestId,
      ip,
      before: { name: before.name, phone: before.phone, address: before.address },
      after: { name: updated.name, phone: updated.phone, address: updated.address },
    });
    return updated;
  }

  async listWarehouses({ auth, branchId }) {
    await this.get({ auth, branchId }); // existence + tenant check
    return this.repo.listWarehouses(this.#ctx(auth), branchId);
  }

  async createWarehouse({ auth, branchId, input, requestId, ip }) {
    await this.get({ auth, branchId });
    let warehouse;
    try {
      warehouse = await this.repo.createWarehouse(this.#ctx(auth), branchId, input);
    } catch (err) {
      if (err && err.code === '23505') throw conflict('Warehouse code already exists');
      throw err;
    }
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'warehouse.created',
      entityType: 'warehouse',
      entityId: warehouse.id,
      requestId,
      ip,
      after: { code: warehouse.code, name: warehouse.name, branchId },
    });
    return warehouse;
  }
}
