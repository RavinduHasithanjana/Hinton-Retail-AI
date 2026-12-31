import {
  BarChart3,
  Bell,
  Brain,
  ClipboardList,
  CloudOff,
  Coins,
  FileText,
  LayoutDashboard,
  Package,
  Percent,
  Receipt,
  ScrollText,
  Settings,
  ShoppingCart,
  Store,
  Truck,
  Users,
  Wallet,
  Warehouse,
  Wrench,
  type LucideIcon,
} from 'lucide-react';

/**
 * Sidebar navigation (spec §29) — every section declares the permission it
 * needs; the sidebar hides what the token lacks and the API enforces the
 * same rules server-side (hiding is UX, not security).
 */
export interface NavSection {
  key: string;
  label: string;
  path: string;
  icon: LucideIcon;
  /** null = always visible (own profile/settings). */
  permission: string | null;
  /** The phase that delivers this module; shown on placeholder pages. */
  arrives?: string;
}

export const NAV_SECTIONS: NavSection[] = [
  { key: 'dashboard', label: 'Dashboard', path: '/dashboard', icon: LayoutDashboard, permission: 'dashboard.view' },
  { key: 'pos', label: 'POS Billing', path: '/pos', icon: ShoppingCart, permission: 'sales.write', arrives: 'Phase 2' },
  { key: 'sales', label: 'Sales', path: '/sales', icon: Receipt, permission: 'sales.read', arrives: 'Phase 2' },
  { key: 'quotations', label: 'Quotations', path: '/quotations', icon: FileText, permission: 'quotations.read', arrives: 'Phase 4' },
  { key: 'products', label: 'Products', path: '/products', icon: Package, permission: 'products.read', arrives: 'Phase 2' },
  { key: 'inventory', label: 'Inventory', path: '/inventory', icon: Warehouse, permission: 'inventory.read', arrives: 'Phase 2' },
  { key: 'purchases', label: 'Purchases', path: '/purchases', icon: ClipboardList, permission: 'purchases.read', arrives: 'Phase 2' },
  { key: 'suppliers', label: 'Suppliers', path: '/suppliers', icon: Truck, permission: 'suppliers.read', arrives: 'Phase 2' },
  { key: 'customers', label: 'Customers', path: '/customers', icon: Users, permission: 'customers.read', arrives: 'Phase 2' },
  { key: 'contractors', label: 'Contractors', path: '/contractors', icon: Wrench, permission: 'customers.read', arrives: 'Phase 2' },
  { key: 'cheques', label: 'Cheques', path: '/cheques', icon: ScrollText, permission: 'cheques.read', arrives: 'Phase 3' },
  { key: 'accounting', label: 'Accounting', path: '/accounting', icon: Coins, permission: 'accounting.read', arrives: 'Phase 3' },
  { key: 'expenses', label: 'Expenses', path: '/expenses', icon: Wallet, permission: 'expenses.read', arrives: 'Phase 3' },
  { key: 'deliveries', label: 'Deliveries', path: '/deliveries', icon: Truck, permission: 'deliveries.read', arrives: 'Phase 4' },
  { key: 'promotions', label: 'Promotions', path: '/promotions', icon: Percent, permission: 'promotions.read', arrives: 'Phase 4' },
  { key: 'crm', label: 'CRM', path: '/crm', icon: Store, permission: 'crm.read', arrives: 'Phase 4' },
  { key: 'reports', label: 'Reports', path: '/reports', icon: BarChart3, permission: 'reports.view', arrives: 'Phase 3' },
  { key: 'ai', label: 'Hinton AI', path: '/ai', icon: Brain, permission: 'ai.use', arrives: 'Phase 6' },
  { key: 'notifications', label: 'Notifications', path: '/notifications', icon: Bell, permission: 'notifications.read', arrives: 'Phase 4' },
  { key: 'sync', label: 'Offline Sync', path: '/sync', icon: CloudOff, permission: 'sales.write', arrives: 'Phase 5' },
  { key: 'settings', label: 'Settings', path: '/settings', icon: Settings, permission: null },
];
