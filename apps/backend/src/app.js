import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yaml';
import { getConfig } from './config/env.js';
import { createLogger } from './config/logger.js';
import { requestId } from './middlewares/request-id.js';
import { apiLimiter } from './middlewares/rate-limit.js';
import { errorHandler } from './middlewares/errors.js';
import { getPool } from './database/pool.js';
import { deepCamel } from './utils/case.js';
import { buildAuthRouter } from './modules/auth/auth-routes.js';
import { buildOrganizationRouter } from './modules/organizations/organization-routes.js';
import { buildBranchRouter } from './modules/branches/branch-routes.js';
import {
  buildPermissionRouter,
  buildRoleRouter,
  buildUserRouter,
} from './modules/users/user-routes.js';
import { buildAuditRouter } from './modules/audit/audit-routes.js';
import { buildDeviceRouter } from './modules/devices/device-module.js';
import { buildProductRouter } from './modules/products/product-module.js';
import { buildInventoryRouter } from './modules/inventory/inventory-module.js';
import { buildCustomerRouter } from './modules/customers/customer-module.js';
import { buildSalesRouter } from './modules/sales/sales-routes.js';
import { buildPosOpsRouter } from './modules/sales/pos-ops-module.js';
import { buildSearchRouter } from './modules/search/search-module.js';
import { buildSupplierRouter } from './modules/suppliers/supplier-module.js';
import { buildPurchasesRouter } from './modules/purchases/purchase-module.js';
import { buildCustomerPaymentRouter } from './modules/customers/customer-payments-module.js';
import { buildAccountingRouter } from './modules/accounting/accounting-module.js';
import { buildBankingRouter } from './modules/banking/banking-module.js';
import { buildChequesRouter } from './modules/cheques/cheques-module.js';
import { buildExpensesRouter } from './modules/expenses/expenses-module.js';
import { buildReportsRouter } from './modules/reports/reports-module.js';
import { buildSyncRouter } from './modules/sync/sync-module.js';
import { buildQuotationsRouter } from './modules/quotations/quotations-module.js';
import { buildDeliveriesRouter } from './modules/deliveries/deliveries-module.js';
import { buildPromotionsRouter, buildCrmRouter } from './modules/crm/crm-module.js';
import { buildNotificationsRouter } from './modules/notifications/notifications-module.js';
import { buildAiRouter } from './modules/ai/ai-module.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const config = getConfig();
  const logger = createLogger();
  const app = express();

  // Trust exactly one reverse-proxy hop in production so req.ip is real;
  // a bare `true` would let clients spoof IPs and bypass rate limiting.
  app.set('trust proxy', config.isProduction ? 1 : false);
  app.disable('x-powered-by');

  app.use(helmet());
  app.use(
    cors({
      origin: config.CORS_ORIGIN.split(',').map((o) => o.trim()),
      credentials: false,
      exposedHeaders: ['X-Request-Id'],
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(requestId());

  // Response serialization: every success envelope's `data`/`meta` is
  // converted from snake_case (SQL rows) to the camelCase API contract
  // (docs/api-contracts.md, @hinton/shared-types). Plain camelCase objects
  // pass through deepCamel unchanged; error envelopes are untouched.
  app.use((req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (body && typeof body === 'object' && 'data' in body && !('error' in body)) {
        return originalJson({
          ...body,
          data: deepCamel(body.data),
          ...(body.meta ? { meta: deepCamel(body.meta) } : {}),
        });
      }
      return originalJson(body);
    };
    next();
  });

  // Health check — before auth; reports real DB connectivity.
  app.get('/health', async (req, res) => {
    try {
      await getPool().query('SELECT 1');
      res.json({ data: { status: 'ok', database: 'up', time: new Date().toISOString() } });
    } catch {
      res.status(503).json({ data: { status: 'degraded', database: 'down' } });
    }
  });

  // OpenAPI + Swagger UI (spec is loaded once at startup, synchronously).
  const apiPrefix = config.API_PREFIX;
  let openapiDoc = null;
  const loadOpenapi = () => {
    if (!openapiDoc) {
      try {
        const raw = readFileSync(join(__dirname, 'docs', 'openapi.yaml'), 'utf8');
        openapiDoc = YAML.parse(raw);
      } catch {
        // Missing spec file must not take the API down; docs show a stub.
        openapiDoc = { openapi: '3.1.0', info: { title: 'Hinton Retail API', version: 'stub' }, paths: {} };
      }
    }
    return openapiDoc;
  };
  app.use(`${apiPrefix}/docs`, swaggerUi.serve, swaggerUi.setup(loadOpenapi(), {
    swaggerOptions: { docExpansion: 'none', tryItOutEnabled: false },
  }));
  app.get(`${apiPrefix}/docs-json`, (_req, res) => {
    res.json(loadOpenapi());
  });

  // Versioned API.
  const api = express.Router();
  api.use(apiLimiter);
  api.use('/auth', buildAuthRouter());
  api.use('/organizations', buildOrganizationRouter());
  api.use('/branches', buildBranchRouter());
  api.use('/users', buildUserRouter());
  api.use('/roles', buildRoleRouter());
  api.use('/permissions', buildPermissionRouter());
  api.use('/audit-logs', buildAuditRouter());
  api.use('/devices', buildDeviceRouter());
  api.use('/products', buildProductRouter());
  api.use('/inventory', buildInventoryRouter());
  api.use('/customers', buildCustomerRouter());
  api.use('/sales', buildSalesRouter());
  api.use('/pos-ops', buildPosOpsRouter());
  api.use('/search', buildSearchRouter());
  api.use('/suppliers', buildSupplierRouter());
  api.use('/purchases', buildPurchasesRouter());
  api.use('/customer-payments', buildCustomerPaymentRouter());
  api.use('/accounting', buildAccountingRouter());
  api.use('/banking', buildBankingRouter());
  api.use('/cheques', buildChequesRouter());
  api.use('/expenses', buildExpensesRouter());
  api.use('/reports', buildReportsRouter());
  api.use('/sync', buildSyncRouter());
  api.use('/quotations', buildQuotationsRouter());
  api.use('/deliveries', buildDeliveriesRouter());
  api.use('/promotions', buildPromotionsRouter());
  api.use('/crm', buildCrmRouter());
  api.use('/notifications', buildNotificationsRouter());
  api.use('/ai', buildAiRouter());
  app.use(apiPrefix, api);

  // 404 for unknown API paths (envelope-shaped), then the error handler.
  app.use((req, res, next) => {
    if (res.headersSent) return next();
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: `No route matches ${req.method} ${req.path}`,
        requestId: req.requestId ?? 'unknown',
      },
    });
  });
  app.use(errorHandler(logger));

  return app;
}
