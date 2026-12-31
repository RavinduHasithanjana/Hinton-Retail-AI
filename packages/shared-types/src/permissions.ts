/**
 * Granular permission catalog — single source of truth.
 * Seeded into the `permissions` table and used to type-guard routes.
 * Adding a permission here + re-running the seed makes it available to every org.
 */

export const PERMISSIONS = [
  // workspace
  'dashboard.view',
  // products & catalog
  'products.read',
  'products.write',
  'products.cost.view',
  'products.import',
  // inventory
  'inventory.read',
  'inventory.adjust',
  'inventory.transfer',
  'inventory.count',
  // purchasing & suppliers
  'purchases.read',
  'purchases.write',
  'purchases.approve',
  'suppliers.read',
  'suppliers.manage',
  // customers & credit
  'customers.read',
  'customers.manage',
  'customers.credit.view',
  // sales & POS
  'sales.read',
  'sales.write',
  'sales.void',
  'sales.return',
  'sales.discount.approve',
  // quotations
  'quotations.read',
  'quotations.write',
  'quotations.approve',
  // payments & cheques
  'payments.read',
  'payments.manage',
  'cheques.read',
  'cheques.manage',
  // accounting & reports
  'accounting.read',
  'accounting.post',
  'accounting.period.close',
  'reports.view',
  'reports.financial.view',
  // expenses
  'expenses.read',
  'expenses.manage',
  'expenses.approve',
  // deliveries
  'deliveries.read',
  'deliveries.manage',
  // promotions & CRM
  'promotions.read',
  'promotions.manage',
  'crm.read',
  'crm.manage',
  'crm.messages.send',
  // AI
  'ai.use',
  'ai.actions.approve',
  // notifications
  'notifications.read',
  // administration
  'users.read',
  'users.manage',
  'roles.read',
  'roles.manage',
  'branches.read',
  'branches.manage',
  'organization.settings.manage',
  'audit.read',
  'sync.manage',
  'settings.terminal.manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export type PermissionSet = ReadonlySet<Permission>;

/** Role keys reserved by the platform; orgs may add custom roles but not reuse these keys. */
export const SYSTEM_ROLE_KEYS = [
  'super_admin',
  'business_owner',
  'branch_manager',
  'accountant',
  'cashier',
  'inventory_manager',
  'sales_representative',
  'delivery_coordinator',
] as const;

export type SystemRoleKey = (typeof SYSTEM_ROLE_KEYS)[number];

export interface RoleDefinition {
  key: string;
  name: string;
  description: string;
  permissions: readonly Permission[];
}

const all = (filter?: (p: Permission) => boolean): Permission[] =>
  filter ? PERMISSIONS.filter(filter) : [...PERMISSIONS];

/**
 * Default permission grants for the 8 seeded roles (spec §4).
 * Orgs may customize after seeding. Cashier deliberately lacks cost/profit
 * visibility (`products.cost.view`, `reports.financial.view`).
 */
export const DEFAULT_ROLE_DEFINITIONS: readonly RoleDefinition[] = [
  {
    key: 'super_admin',
    name: 'Super Admin',
    description: 'Platform administrator with every permission.',
    permissions: all(),
  },
  {
    key: 'business_owner',
    name: 'Business Owner',
    description: 'Full control of the organization.',
    permissions: all(),
  },
  {
    key: 'branch_manager',
    name: 'Branch Manager',
    description: 'Runs a branch: staff, stock, sales, approvals and reports.',
    permissions: all(
      (p) =>
        p !== 'accounting.post' &&
        p !== 'accounting.period.close' &&
        p !== 'roles.manage' &&
        p !== 'organization.settings.manage' &&
        p !== 'sync.manage' &&
        p !== 'crm.messages.send' &&
        p !== 'ai.actions.approve',
    ),
  },
  {
    key: 'accountant',
    name: 'Accountant',
    description: 'Financial records: accounting, payments, cheques, expenses, reports.',
    permissions: [
      'dashboard.view',
      'products.read',
      'inventory.read',
      'purchases.read',
      'suppliers.read',
      'suppliers.manage',
      'customers.read',
      'customers.credit.view',
      'sales.read',
      'quotations.read',
      'payments.read',
      'payments.manage',
      'cheques.read',
      'cheques.manage',
      'accounting.read',
      'accounting.post',
      'accounting.period.close',
      'reports.view',
      'reports.financial.view',
      'expenses.read',
      'expenses.manage',
      'expenses.approve',
      'deliveries.read',
      'notifications.read',
      'users.read',
      'audit.read',
    ],
  },
  {
    key: 'cashier',
    name: 'Counter / Cashier',
    description:
      'Counter POS billing, sales, customers & credit collection, and stock changes (no costs or financial reports).',
    permissions: [
      'sales.read',
      'sales.write',
      'sales.return',
      'products.read',
      'branches.read',
      'inventory.read',
      'inventory.adjust',
      'inventory.transfer',
      'inventory.count',
      'customers.read',
      'customers.manage',
      'customers.credit.view',
      'quotations.read',
      'payments.read',
      'payments.manage',
      'deliveries.read',
      'notifications.read',
    ],
  },
  {
    key: 'inventory_manager',
    name: 'Inventory Manager',
    description: 'Catalog, stock levels, purchasing and goods receiving.',
    permissions: [
      'dashboard.view',
      'products.read',
      'products.write',
      'products.cost.view',
      'products.import',
      'inventory.read',
      'inventory.adjust',
      'inventory.transfer',
      'inventory.count',
      'purchases.read',
      'purchases.write',
      'suppliers.read',
      'suppliers.manage',
      'deliveries.read',
      'deliveries.manage',
      'reports.view',
      'notifications.read',
    ],
  },
  {
    key: 'sales_representative',
    name: 'Sales Representative',
    description: 'Quotations, customer relationships and counter sales.',
    permissions: [
      'dashboard.view',
      'products.read',
      'customers.read',
      'customers.manage',
      'sales.read',
      'sales.write',
      'quotations.read',
      'quotations.write',
      'crm.read',
      'crm.manage',
      'deliveries.read',
      'notifications.read',
    ],
  },
  {
    key: 'delivery_coordinator',
    name: 'Delivery Coordinator',
    description: 'Delivery scheduling, dispatch and proof of delivery.',
    permissions: [
      'dashboard.view',
      'deliveries.read',
      'deliveries.manage',
      'products.read',
      'customers.read',
      'sales.read',
      'notifications.read',
    ],
  },
];
