import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ChevronsLeft, ChevronsRight, LogOut, Moon, Sun, HardHat, Search, Wifi, WifiOff, RefreshCw, Bell } from 'lucide-react';
import { NAV_SECTIONS } from '@/config/navigation';
import { useAuthStore } from '@/stores/auth-store';
import { useUiStore } from '@/stores/ui-store';
import { useSyncStore } from '@/stores/sync-store';
import { logout } from '@/api/auth-api';
import { api } from '@/api/client';
import { formatMoney } from '@hinton/shared-utils';
import { Button } from '@/components/ui';
import { cn } from '@/utils/cn';

interface GlobalSearchResult {
  products: Array<{ id: string; sku: string; name: string; retailPrice: string }>;
  customers: Array<{ id: string; code: string; name: string; phone: string | null }>;
  suppliers: Array<{ id: string; code: string; name: string; phone: string | null }>;
  sales: Array<{ id: string; invoiceNo: string; total: string; customerName: string | null }>;
}

/**
 * Dashboard shell: collapsible sidebar (permission-filtered sections),
 * top bar with live Ctrl+K global search, theme toggle and user menu.
 */
export function AppLayout(): React.JSX.Element {
  const { me, hasPermission, setUnauthenticated } = useAuthStore();
  const { sidebarCollapsed, toggleSidebar, theme, toggleTheme } = useUiStore();
  const { isOnline, isSyncing, pendingCount, conflictCount, bootstrap, probeHealth } = useSyncStore();
  const navigate = useNavigate();

  // Initialize local SQLite metadata + periodic connectivity probe + reconnect flush.
  useEffect(() => {
    void bootstrap().then(() => probeHealth());
    const onOnline = () => void probeHealth();
    const onOffline = () => void probeHealth();
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    const interval = setInterval(() => void probeHealth(), 25_000);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      clearInterval(interval);
    };
  }, [bootstrap, probeHealth]);

  const [globalQ, setGlobalQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(globalQ.trim()), 200);
    return () => clearTimeout(timer);
  }, [globalQ]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
        setSearchOpen(true);
      }
      if (e.key === 'Escape') setSearchOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const searchRes = useQuery({
    queryKey: ['global-search', debouncedQ],
    queryFn: () => api<GlobalSearchResult>(`/search?q=${encodeURIComponent(debouncedQ)}`),
    enabled: debouncedQ.length >= 2,
  });

  // Unread-alert badge (Phase 4): poll a tiny unread query for the bell.
  const notifRes = useQuery({
    queryKey: ['notifications', 'badge'],
    queryFn: () => api<unknown[]>('/notifications?unreadOnly=true&limit=1'),
    refetchInterval: 60_000,
    enabled: hasPermission('notifications.read'),
  });
  const unreadCount = notifRes.data?.meta?.unreadCount ?? 0;

  const visibleSections = NAV_SECTIONS.filter(
    (section) => section.permission === null || hasPermission(section.permission),
  );

  const onLogout = async () => {
    await logout();
    setUnauthenticated();
    navigate('/login', { replace: true });
  };

  const results = searchRes.data?.data;
  const hasAnyResult =
    results &&
    (results.products.length > 0 ||
      results.customers.length > 0 ||
      results.suppliers.length > 0 ||
      results.sales.length > 0);

  const jump = (path: string) => {
    setSearchOpen(false);
    setGlobalQ('');
    navigate(path);
  };

  return (
    <div className="flex h-full bg-background text-foreground">
      {/* Sidebar */}
      <aside
        className={cn(
          'flex shrink-0 flex-col border-r border-border bg-card transition-[width] duration-150',
          sidebarCollapsed ? 'w-14' : 'w-56',
        )}
      >
        <div className="flex h-14 items-center gap-2 px-3">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10">
            <HardHat className="h-4 w-4 text-primary" aria-hidden />
          </div>
          {!sidebarCollapsed && (
            <div className="overflow-hidden">
              <div className="truncate text-sm font-semibold">Hinton Retail</div>
              <div className="truncate text-[11px] text-muted">{me?.organization?.name}</div>
            </div>
          )}
        </div>

        <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-2 py-2" aria-label="Main">
          {visibleSections.map((section) => (
            <NavLink
              key={section.key}
              to={section.path}
              title={section.label}
              className={({ isActive }) =>
                cn(
                  'flex items-center gap-3 rounded-md px-2.5 py-2 text-sm transition-colors',
                  isActive
                    ? 'bg-primary/10 font-medium text-primary'
                    : 'text-muted hover:bg-background hover:text-foreground',
                )
              }
            >
              <section.icon className="h-4 w-4 shrink-0" aria-hidden />
              {!sidebarCollapsed && <span className="truncate">{section.label}</span>}
            </NavLink>
          ))}
        </nav>

        <div className="border-t border-border p-2">
          <button
            type="button"
            onClick={toggleSidebar}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-muted hover:bg-background"
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {sidebarCollapsed ? (
              <ChevronsRight className="h-4 w-4" aria-hidden />
            ) : (
              <>
                <ChevronsLeft className="h-4 w-4" aria-hidden />
                Collapse
              </>
            )}
          </button>
        </div>
      </aside>

      {/* Main column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
          <div className="relative hidden w-80 items-center md:flex">
            <Search className="pointer-events-none absolute left-2.5 h-4 w-4 text-muted" aria-hidden />
            <input
              ref={searchInputRef}
              type="search"
              value={globalQ}
              onFocus={() => setSearchOpen(true)}
              onBlur={() => setTimeout(() => setSearchOpen(false), 180)}
              onChange={(e) => {
                setGlobalQ(e.target.value);
                setSearchOpen(true);
              }}
              placeholder="Search products, customers, invoices… (Ctrl+K)"
              className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted focus:outline-none"
              aria-label="Global search"
            />
            {searchOpen && debouncedQ.length >= 2 && (
              <div className="absolute left-0 right-0 top-9 z-40 max-h-80 overflow-y-auto rounded-md border border-border bg-card p-2 text-xs shadow-lg">
                {searchRes.isFetching && <p className="p-2 text-muted">Searching…</p>}
                {!searchRes.isFetching && !hasAnyResult && (
                  <p className="p-2 text-muted">No matches for “{debouncedQ}”.</p>
                )}
                {results && results.products.length > 0 && (
                  <div className="mb-2">
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase text-muted">Products</div>
                    {results.products.map((p) => (
                      <button key={p.id} type="button" onMouseDown={() => jump('/products')} className="flex w-full justify-between rounded px-2 py-1.5 text-left hover:bg-background">
                        <span className="truncate font-medium">{p.name} <span className="text-muted">({p.sku})</span></span>
                        <span>{formatMoney(p.retailPrice)}</span>
                      </button>
                    ))}
                  </div>
                )}
                {results && results.customers.length > 0 && (
                  <div className="mb-2">
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase text-muted">Customers</div>
                    {results.customers.map((c) => (
                      <button key={c.id} type="button" onMouseDown={() => jump('/customers')} className="flex w-full justify-between rounded px-2 py-1.5 text-left hover:bg-background">
                        <span className="truncate font-medium">{c.name}</span>
                        <span className="text-muted">{c.phone ?? c.code}</span>
                      </button>
                    ))}
                  </div>
                )}
                {results && results.suppliers.length > 0 && (
                  <div className="mb-2">
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase text-muted">Suppliers</div>
                    {results.suppliers.map((s) => (
                      <button key={s.id} type="button" onMouseDown={() => jump('/suppliers')} className="flex w-full justify-between rounded px-2 py-1.5 text-left hover:bg-background">
                        <span className="truncate font-medium">{s.name}</span>
                        <span className="text-muted">{s.phone ?? s.code}</span>
                      </button>
                    ))}
                  </div>
                )}
                {results && results.sales.length > 0 && (
                  <div>
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase text-muted">Sales Invoices</div>
                    {results.sales.map((s) => (
                      <button key={s.id} type="button" onMouseDown={() => jump('/sales')} className="flex w-full justify-between rounded px-2 py-1.5 text-left hover:bg-background">
                        <span className="font-mono font-medium">{s.invoiceNo}</span>
                        <span>{formatMoney(s.total)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="ml-auto flex items-center gap-2">
            {hasPermission('notifications.read') && (
              <button
                type="button"
                onClick={() => navigate('/notifications')}
                className="relative inline-flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-background hover:text-foreground"
                title={`Notifications${unreadCount > 0 ? ` — ${unreadCount} unread` : ''}`}
                aria-label={`Notifications, ${unreadCount} unread`}
              >
                <Bell className="h-4 w-4" aria-hidden />
                {unreadCount > 0 && (
                  <span
                    className={cn(
                      'absolute -right-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold leading-4 text-white',
                      unreadCount > 99 && 'px-1.5',
                    )}
                  >
                    {unreadCount > 99 ? '99+' : unreadCount}
                  </span>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => navigate('/sync')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors',
                conflictCount > 0
                  ? 'border-red-300 bg-red-500/10 text-red-600'
                  : !isOnline
                    ? 'border-amber-300 bg-amber-500/10 text-amber-600'
                    : pendingCount > 0
                      ? 'border-blue-300 bg-blue-500/10 text-blue-600'
                      : 'border-emerald-300/70 text-emerald-600 hover:bg-background',
              )}
              title="Offline POS sync status & reconciliation"
            >
              {isSyncing ? (
                <RefreshCw className="h-3 w-3 animate-spin" aria-hidden />
              ) : isOnline ? (
                <Wifi className="h-3 w-3" aria-hidden />
              ) : (
                <WifiOff className="h-3 w-3" aria-hidden />
              )}
              <span>{isOnline ? 'Online' : 'Offline'}</span>
              {pendingCount > 0 && <span>· {pendingCount} queued</span>}
              {conflictCount > 0 && <span>· {conflictCount} conflict{conflictCount > 1 ? 's' : ''}</span>}
            </button>
            {me?.branch && (
              <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted">
                {me.branch.name}
              </span>
            )}
            <Button variant="ghost" size="icon" onClick={toggleTheme} aria-label="Toggle theme">
              {theme === 'dark' ? <Sun className="h-4 w-4" aria-hidden /> : <Moon className="h-4 w-4" aria-hidden />}
            </Button>
            <div className="flex items-center gap-2 border-l border-border pl-3">
              <div className="text-right">
                <div className="text-xs font-medium">{me?.user?.fullName}</div>
                <div className="text-[11px] text-muted">{me?.user?.email}</div>
              </div>
              <Button variant="ghost" size="icon" onClick={onLogout} aria-label="Log out">
                <LogOut className="h-4 w-4" aria-hidden />
              </Button>
            </div>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
