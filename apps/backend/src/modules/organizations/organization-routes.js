import { Router } from 'express';
import { updateOrganizationSchema, upsertSettingSchema } from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { OrganizationService } from './organization-service.js';

/** Maps validated patch payloads to safe column names (never trust client keys). */
const COLUMN_MAP = {
  name: 'name',
  legalName: 'legal_name',
  registrationNo: 'registration_no',
  taxNumber: 'tax_number',
  phone: 'phone',
  email: 'email',
  address: 'address',
  logoUrl: 'logo_url',
};

export function buildOrganizationRouter() {
  const service = new OrganizationService();
  const router = Router();
  router.use(authenticate);

  router.get('/me', async (req, res, next) => {
    try {
      const org = await service.getMyOrganization({ auth: req.auth });
      res.json({ data: org });
    } catch (err) {
      next(err);
    }
  });

  router.patch(
    '/me',
    requirePermission('organization.settings.manage'),
    validate('body', updateOrganizationSchema),
    async (req, res, next) => {
      try {
        const patch = {};
        for (const [field, column] of Object.entries(COLUMN_MAP)) {
          if (field in req.body) patch[column] = req.body[field];
        }
        const org = await service.updateMyOrganization({
          auth: req.auth,
          patch,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: org });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/me/settings',
    requirePermission('organization.settings.manage'),
    async (req, res, next) => {
      try {
        const settings = await service.listSettings({ auth: req.auth });
        res.json({ data: settings });
      } catch (err) {
        next(err);
      }
    },
  );

  router.put(
    '/me/settings',
    requirePermission('organization.settings.manage'),
    validate('body', upsertSettingSchema),
    async (req, res, next) => {
      try {
        const setting = await service.upsertSetting({
          auth: req.auth,
          key: req.body.key,
          value: req.body.value,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: setting });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
