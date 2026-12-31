import { useAuthStore } from '@/stores/auth-store';
import { SettingsNav } from '@/components/settings-nav';
import { Badge, Card, CardContent, CardHeader, CardTitle } from '@/components/ui';
import { NAV_SECTIONS } from '@/config/navigation';

/** Settings → Profile: the user's identity, roles and effective permissions. */
export function ProfilePage(): React.JSX.Element {
  const { me } = useAuthStore();
  if (!me) return <></>;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <SettingsNav />
      <div>
        <h1 className="text-xl font-semibold">Profile</h1>
        <p className="text-sm text-muted">Your account and effective permissions.</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Account</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-2 gap-y-2 text-sm">
          <span className="text-muted">Name</span>
          <span>{me.user.fullName}</span>
          <span className="text-muted">Email</span>
          <span>{me.user.email}</span>
          <span className="text-muted">Phone</span>
          <span>{me.user.phone ?? '—'}</span>
          <span className="text-muted">Organization</span>
          <span>{me.organization?.name}</span>
          {me.branch && (
            <>
              <span className="text-muted">Terminal branch</span>
              <span>{me.branch.name}</span>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Roles</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-1.5">
          {me.user.roles.map((role) => (
            <Badge key={`${role.id}-${role.branchId ?? 'all'}`}>
              {role.name}
              {role.branchId ? ' (branch-scoped)' : ''}
            </Badge>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Effective permissions ({me.permissions.length})</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-1">
          {me.permissions.map((p) => (
            <code key={p} className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted">
              {p}
            </code>
          ))}
        </CardContent>
      </Card>

      <p className="text-xs text-muted">
        Navigation sections you cannot see (e.g.{' '}
        {NAV_SECTIONS.filter((s) => s.permission && !me.permissions.includes(s.permission))
          .slice(0, 3)
          .map((s) => s.label)
          .join(', ')}
        ) require permissions your roles do not include.
      </p>
    </div>
  );
}
