import { notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import { OrganizationRepository } from './organization-repository.js';

/** Organizations service — business rules for tenant settings. */
export class OrganizationService {
  constructor({ repository = new OrganizationRepository() } = {}) {
    this.repo = repository;
  }

  async getMyOrganization({ auth }) {
    const org = await this.repo.findById(
      { organizationId: auth.organizationId, userId: auth.userId },
      auth.organizationId,
    );
    if (!org) throw notFound('Organization not found');
    return org;
  }

  async updateMyOrganization({ auth, patch, requestId, ip }) {
    const before = await this.getMyOrganization({ auth });
    const updated = await this.repo.update(
      { organizationId: auth.organizationId, userId: auth.userId },
      auth.organizationId,
      patch,
    );
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'organization.updated',
      entityType: 'organization',
      entityId: auth.organizationId,
      requestId,
      ip,
      before: { name: before.name, phone: before.phone, address: before.address },
      after: { name: updated.name, phone: updated.phone, address: updated.address },
    });
    return updated;
  }

  async listSettings({ auth }) {
    return this.repo.listSettings(
      { organizationId: auth.organizationId, userId: auth.userId },
      auth.organizationId,
    );
  }

  async upsertSetting({ auth, key, value, requestId, ip }) {
    const ctx = { organizationId: auth.organizationId, userId: auth.userId };
    const updated = await this.repo.upsertSetting(ctx, auth.organizationId, key, value, auth.userId);
    await recordAudit({
      organizationId: auth.organizationId,
      userId: auth.userId,
      action: 'organization.setting_updated',
      entityType: 'setting',
      entityId: key,
      requestId,
      ip,
      after: { key, value },
    });
    return updated;
  }
}
