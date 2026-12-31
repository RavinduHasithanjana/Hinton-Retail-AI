import { useEffect } from 'react';
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { restoreSession } from '@/api/auth-api';
import { useAuthStore } from '@/stores/auth-store';
import { AppLayout } from '@/layouts/app-layout';
import { LoginPage } from '@/pages/login';
import { DashboardPage } from '@/pages/dashboard';
import { SessionsPage } from '@/pages/settings-sessions';
import { ProfilePage } from '@/pages/settings-profile';
import { UsersSettingsPage } from '@/pages/settings-users';
import { NotImplementedPage } from '@/pages/not-implemented';
import { PosPage } from '@/pages/pos';
import { ProductsPage } from '@/pages/products';
import { InventoryPage } from '@/pages/inventory';
import { CustomersPage } from '@/pages/customers';
import { SalesPage } from '@/pages/sales';
import { SuppliersPage } from '@/pages/suppliers';
import { PurchasesPage } from '@/pages/purchases';
import { ChequesPage } from '@/pages/cheques';
import { ExpensesPage } from '@/pages/expenses';
import { AccountingPage } from '@/pages/accounting';
import { ReportsPage } from '@/pages/reports';
import { SyncPage } from '@/pages/sync';
import { QuotationsPage } from '@/pages/quotations';
import { DeliveriesPage } from '@/pages/deliveries';
import { CrmPage } from '@/pages/crm';
import { NotificationsPage } from '@/pages/notifications';
import { AiPage } from '@/pages/ai';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 30_000, refetchOnWindowFocus: false } },
});

function Protected({ children }: { children: React.JSX.Element }): React.JSX.Element {
  const { status } = useAuthStore();
  if (status === 'restoring') return <div className="h-full bg-background" aria-label="Restoring session" />;
  if (status === 'unauthenticated') return <Navigate to="/login" replace />;
  return children;
}

/** Route-level RBAC guard: mirrors server-side permissions so restricted URLs redirect cleanly. */
function RequirePerm({ permission, children }: { permission: string; children: React.JSX.Element }): React.JSX.Element {
  const { hasPermission } = useAuthStore();
  if (!hasPermission(permission)) {
    return <Navigate to={hasPermission('dashboard.view') ? '/dashboard' : '/pos'} replace />;
  }
  return children;
}

function HomeRedirect(): React.JSX.Element {
  const { hasPermission } = useAuthStore();
  return <Navigate to={hasPermission('dashboard.view') ? '/dashboard' : '/pos'} replace />;
}

function SettingsIndex(): React.JSX.Element {
  return <Navigate to="/settings/profile" replace />;
}

export function App(): React.JSX.Element {
  const { status, setAuthenticated, setUnauthenticated } = useAuthStore();
  const navigate = useNavigate();

  // Boot: rotate the stored refresh token into a fresh session, if any.
  useEffect(() => {
    void (async () => {
      const me = await restoreSession();
      if (me) setAuthenticated(me);
      else setUnauthenticated();
    })();
  }, [setAuthenticated, setUnauthenticated]);

  // When authentication state settles, land the user on an appropriate page.
  useEffect(() => {
    if (status === 'unauthenticated') navigate('/login', { replace: true });
  }, [status, navigate]);

  return (
    <QueryClientProvider client={queryClient}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route
          element={
            <Protected>
              <AppLayout />
            </Protected>
          }
        >
          <Route path="/dashboard" element={<RequirePerm permission="dashboard.view"><DashboardPage /></RequirePerm>} />
          <Route path="/pos" element={<RequirePerm permission="sales.write"><PosPage /></RequirePerm>} />
          <Route path="/products" element={<RequirePerm permission="products.read"><ProductsPage /></RequirePerm>} />
          <Route path="/inventory" element={<RequirePerm permission="inventory.read"><InventoryPage /></RequirePerm>} />
          <Route path="/customers" element={<RequirePerm permission="customers.read"><CustomersPage /></RequirePerm>} />
          <Route path="/contractors" element={<RequirePerm permission="customers.read"><CustomersPage contractorsOnly /></RequirePerm>} />
          <Route path="/sales" element={<RequirePerm permission="sales.read"><SalesPage /></RequirePerm>} />
          <Route path="/purchases" element={<RequirePerm permission="purchases.read"><PurchasesPage /></RequirePerm>} />
          <Route path="/suppliers" element={<RequirePerm permission="suppliers.read"><SuppliersPage /></RequirePerm>} />
          <Route path="/cheques" element={<RequirePerm permission="cheques.read"><ChequesPage /></RequirePerm>} />
          <Route path="/accounting" element={<RequirePerm permission="accounting.read"><AccountingPage /></RequirePerm>} />
          <Route path="/expenses" element={<RequirePerm permission="expenses.read"><ExpensesPage /></RequirePerm>} />
          <Route path="/reports" element={<RequirePerm permission="reports.view"><ReportsPage /></RequirePerm>} />
          <Route path="/quotations" element={<RequirePerm permission="quotations.read"><QuotationsPage /></RequirePerm>} />
          <Route path="/deliveries" element={<RequirePerm permission="deliveries.read"><DeliveriesPage /></RequirePerm>} />
          <Route path="/crm" element={<RequirePerm permission="crm.read"><CrmPage /></RequirePerm>} />
          <Route path="/promotions" element={<RequirePerm permission="promotions.read"><CrmPage initialTab="promotions" /></RequirePerm>} />
          <Route path="/notifications" element={<RequirePerm permission="notifications.read"><NotificationsPage /></RequirePerm>} />
          <Route path="/ai" element={<RequirePerm permission="ai.use"><AiPage /></RequirePerm>} />
          <Route path="/sync" element={<RequirePerm permission="sales.write"><SyncPage /></RequirePerm>} />
          <Route path="/settings" element={<SettingsIndex />} />
          <Route path="/settings/profile" element={<ProfilePage />} />
          <Route path="/settings/sessions" element={<SessionsPage />} />
          <Route path="/settings/users" element={<RequirePerm permission="users.read"><UsersSettingsPage /></RequirePerm>} />
          <Route
            path="*"
            element={<NotImplementedPage title="This module" arrives="a later phase" />}
          />
        </Route>
        <Route path="/" element={<HomeRedirect />} />
      </Routes>
    </QueryClientProvider>
  );
}
