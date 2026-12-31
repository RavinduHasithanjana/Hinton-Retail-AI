import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BellRing, CheckCheck, CreditCard, Package, RefreshCw, ScrollText, WifiOff } from 'lucide-react';
import { api } from '@/api/client';
import { formatBusinessDateTime } from '@hinton/shared-utils';
import { Badge, Button, Card, Skeleton } from '@/components/ui';

interface NotificationRow {
  id: string;
  kind: 'low_stock' | 'cheque_due' | 'credit_overdue' | 'sync_conflict' | 'quote_expired' | 'delivery_failed' | 'expense_due' | 'general';
  title: string;
  body: string;
  data: Record<string, unknown> | null;
  readAt: string | null;
  createdAt: string;
}

const KIND_ICON: Record<string, React.JSX.Element> = {
  low_stock: <Package className="h-4 w-4 text-amber-600" aria-hidden />,
  cheque_due: <ScrollText className="h-4 w-4 text-blue-600" aria-hidden />,
  credit_overdue: <CreditCard className="h-4 w-4 text-red-600" aria-hidden />,
  sync_conflict: <WifiOff className="h-4 w-4 text-violet-600" aria-hidden />,
  general: <AlertTriangle className="h-4 w-4 text-muted" aria-hidden />,
};

/** Phase 4 — Notifications center: live alerts from stock, cheques, credit & sync. */
export function NotificationsPage(): React.JSX.Element {
  const queryClient = useQueryClient();
  const [unreadOnly, setUnreadOnly] = useState(false);

  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['notifications', unreadOnly],
    queryFn: () => api<NotificationRow[]>(`/notifications?unreadOnly=${unreadOnly}&limit=50`),
    refetchInterval: 60_000,
  });

  const generateMut = useMutation({
    mutationFn: () => api('/notifications/generate', { method: 'POST' }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });
  const readMut = useMutation({
    mutationFn: (ids?: string[]) =>
      api('/notifications/read', { method: 'POST', body: ids ? { ids } : {} }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });

  const rows = data?.data ?? [];
  const unreadCount = data?.meta?.unreadCount ?? 0;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Notifications</h1>
          <p className="text-sm text-muted">
            Low stock, cheque maturity, overdue credit &amp; sync conflicts — generated from live data
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            size="sm"
            variant={unreadOnly ? 'default' : 'outline'}
            onClick={() => setUnreadOnly((v) => !v)}
          >
            {unreadOnly ? `Unread only (${unreadCount})` : 'Unread only'}
          </Button>
          <Button size="sm" variant="outline" onClick={() => generateMut.mutate()} disabled={generateMut.isPending}>
            <RefreshCw className={`h-4 w-4 ${generateMut.isPending ? 'animate-spin' : ''}`} />
            Scan for alerts
          </Button>
          <Button size="sm" onClick={() => readMut.mutate()} disabled={readMut.isPending || rows.every((n) => n.readAt)}>
            <CheckCheck className="h-4 w-4" /> Mark all read
          </Button>
        </div>
      </div>

      <Card>
        {isLoading ? (
          <div className="p-4"><Skeleton className="h-16 w-full" /></div>
        ) : isFetching ? (
          <div className="p-2 text-right text-[10px] text-muted">refreshing…</div>
        ) : null}
        <div className="divide-y divide-border/60">
          {rows.map((n) => (
            <div
              key={n.id}
              className={`flex items-start gap-3 px-4 py-3 ${n.readAt ? 'opacity-60' : ''}`}
            >
              <div className="mt-0.5 shrink-0">{KIND_ICON[n.kind] ?? KIND_ICON.general}</div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className={`text-sm ${n.readAt ? '' : 'font-semibold'}`}>{n.title}</span>
                  {!n.readAt && <Badge className="border-blue-300 text-blue-600">new</Badge>}
                </div>
                <p className="text-xs text-muted">{n.body}</p>
                <p className="mt-0.5 text-[10px] text-muted">{formatBusinessDateTime(n.createdAt)}</p>
              </div>
              {!n.readAt && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => readMut.mutate([n.id])}
                  aria-label="Mark as read"
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          ))}
          {rows.length === 0 && (
            <div className="flex flex-col items-center gap-2 px-4 py-10 text-muted">
              <BellRing className="h-8 w-8" aria-hidden />
              <p className="text-sm">No alerts yet. Press “Scan for alerts” to check stock, cheques &amp; credit.</p>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
