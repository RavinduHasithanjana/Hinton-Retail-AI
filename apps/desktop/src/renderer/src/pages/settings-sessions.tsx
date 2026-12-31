import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { api } from '@/api/client';
import type { SessionInfo } from '@hinton/shared-types';
import { formatBusinessDateTime } from '@hinton/shared-utils';
import { SettingsNav } from '@/components/settings-nav';
import { Button, Card, CardContent, CardHeader, CardTitle } from '@/components/ui';

/** Settings → Sessions: list and revoke the current user's sessions (AC-P1.21). */
export function SessionsPage(): React.JSX.Element {
  const queryClient = useQueryClient();

  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['sessions'],
    queryFn: () => api<SessionInfo[]>('/auth/sessions'),
  });

  const revoke = async (id: string) => {
    await api(`/auth/sessions/${id}`, { method: 'DELETE' });
    await queryClient.invalidateQueries({ queryKey: ['sessions'] });
  };

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <SettingsNav />
      <div>
        <h1 className="text-xl font-semibold">Sessions</h1>
        <p className="text-sm text-muted">
          Devices signed in to your account. Revoke anything you do not recognize.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm flex items-center gap-2">
            Active &amp; recent sessions
            {(isLoading || isFetching) && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted" aria-hidden />}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {isLoading ? null : (
            (data?.data ?? []).map((session) => (
              <div
                key={session.id}
                className="flex items-center justify-between gap-3 rounded-md border border-border p-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-sm">
                    <span className="truncate font-medium">
                      {session.deviceName ?? session.userAgent ?? 'Unknown device'}
                    </span>
                    {session.isCurrent && (
                      <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                        This device
                      </span>
                    )}
                    {session.revokedAt && (
                      <span className="text-[10px] uppercase tracking-wide text-muted">revoked</span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-xs text-muted">
                    {session.loginMethod === 'pin' ? 'PIN login' : 'Password'} ·{' '}
                    {session.ip ?? 'unknown IP'} · signed in {formatBusinessDateTime(session.createdAt)}
                  </div>
                </div>
                {!session.revokedAt && !session.isCurrent && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      void revoke(session.id);
                    }}
                  >
                    Revoke
                  </Button>
                )}
              </div>
            ))
          )}
          {!isLoading && (data?.data ?? []).length === 0 && (
            <p className="py-6 text-center text-sm text-muted">No sessions yet.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
