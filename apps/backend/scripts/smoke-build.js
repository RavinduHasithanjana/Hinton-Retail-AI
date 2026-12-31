#!/usr/bin/env node
/**
 * Build smoke check for the plain-JS backend: imports every module entry
 * point with a dummy environment. Catches syntax errors, bad imports and
 * reference errors without needing a database (the pool connects lazily).
 */
process.env.NODE_ENV ||= 'development';
process.env.JWT_ACCESS_SECRET ||= 'smoke-build-secret-value-0123456789abcdef0123456789abcdef';
process.env.JWT_REFRESH_SECRET ||= 'smoke-build-secret-value-fedcba9876543210fedcba9876543210';

const modules = [
  '../src/app.js',
  '../src/server.js',
  '../src/config/env.js',
  '../src/config/logger.js',
  '../src/database/pool.js',
  '../src/database/migrate.js',
  '../src/modules/auth/auth-service.js',
  '../src/modules/organizations/organization-service.js',
  '../src/modules/branches/branch-service.js',
  '../src/modules/users/user-service.js',
  '../src/modules/devices/device-module.js',
  '../src/modules/audit/audit-service.js',
  '../src/modules/products/product-module.js',
  '../src/modules/inventory/inventory-module.js',
  '../src/modules/customers/customer-module.js',
  '../src/modules/customers/customer-payments-module.js',
  '../src/modules/sales/sales-routes.js',
  '../src/modules/sales/pos-ops-module.js',
  '../src/modules/search/search-module.js',
  '../src/modules/suppliers/supplier-module.js',
  '../src/modules/purchases/purchase-module.js',
  '../src/modules/accounting/accounting-module.js',
  '../src/modules/banking/banking-module.js',
  '../src/modules/cheques/cheques-module.js',
  '../src/modules/expenses/expenses-module.js',
  '../src/modules/reports/reports-module.js',
  '../src/modules/sync/sync-module.js',
  '../src/modules/quotations/quotations-module.js',
  '../src/modules/deliveries/deliveries-module.js',
  '../src/modules/crm/crm-module.js',
  '../src/modules/notifications/notifications-module.js',
  '../src/modules/ai/ai-module.js',
  '../src/modules/ai/ai-service.js',
  '../src/modules/ai/tools.js',
  '../src/modules/ai/llm.js',
];

const here = new URL('.', import.meta.url);
let failed = false;
for (const mod of modules) {
  try {
    await import(new URL(mod, here));
    console.log(`ok ${mod}`);
  } catch (err) {
    failed = true;
    console.error(`FAIL ${mod}: ${err.message}`);
  }
}
process.exit(failed ? 1 : 0);
