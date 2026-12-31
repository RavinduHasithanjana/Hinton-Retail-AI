import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, LockOpen, Plus, ShieldBan, ShieldCheck, X } from 'lucide-react';
import { api } from '@/api/client';
import type { Branch } from '@hinton/shared-types';
import { useAuthStore } from '@/stores/auth-store';
import { SettingsNav } from '@/components/settings-nav';
import { Badge, Button, Card, Input, Label, Skeleton } from '@/components/ui';

interface UserRow {
  id: string;
  email: string;
  fullName: string;
  phone: string | null;
  isActive: boolean;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  roles: Array<{ id: string; key: string; name: string; branchId: string | null }>;
}

interface RoleRow {
  id: string;
  key: string;
  name: string;
  description: string | null;
}

/** Settings → Users & Counter Logins (Owner / Admin account provisioning). */
export function UsersSettingsPage(): React.JSX.Element {
  const { hasPermission } = useAuthStore();
  const canManage = hasPermission('users.manage');
  const queryClient = useQueryClient();

  const [showCreate, setShowCreate] = useState(false);
  const [pinModalUser, setPinModalUser] = useState<UserRow | null>(null);
  const [newPin, setNewPin] = useState('');
  const [pwModalUser, setPwModalUser] = useState<UserRow | null>(null);
  const [newPassword, setNewPassword] = useState('');

  const usersQ = useQuery({
    queryKey: ['users'],
    queryFn: () => api<UserRow[]>('/users?pageSize=100'),
  });
  const rolesQ = useQuery({
    queryKey: ['roles'],
    queryFn: () => api<RoleRow[]>('/roles'),
    enabled: canManage,
  });
  const branchesQ = useQuery({
    queryKey: ['branches'],
    queryFn: () => api<Branch[]>('/branches'),
    enabled: canManage,
  });

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ['users'] });

  const createMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/users', { method: 'POST', body }),
    onSuccess: () => {
      setShowCreate(false);
      invalidate();
    },
  });

  const pinMut = useMutation({
    mutationFn: ({ id, pin }: { id: string; pin: string }) =>
      api(`/users/${id}/pin`, { method: 'PATCH', body: { pin } }),
    onSuccess: () => {
      setPinModalUser(null);
      setNewPin('');
      invalidate();
    },
  });

  const pwMut = useMutation({
    mutationFn: ({ id, password }: { id: string; password: string }) =>
      api(`/users/${id}/password`, { method: 'PATCH', body: { newPassword: password } }),
    onSuccess: () => {
      setPwModalUser(null);
      setNewPassword('');
      invalidate();
    },
  });

  const toggleActiveMut = useMutation({
    mutationFn: ({ id, isActive }: { id: string; isActive: boolean }) =>
      isActive
        ? api(`/users/${id}`, { method: 'PATCH', body: { isActive: true } })
        : api(`/users/${id}/deactivate`, { method: 'POST' }),
    onSuccess: invalidate,
  });

  const unlockMut = useMutation({
    mutationFn: (id: string) => api(`/users/${id}/unlock`, { method: 'POST' }),
    onSuccess: invalidate,
  });

  const users = usersQ.data?.data ?? [];
  const roles = rolesQ.data?.data ?? [];
  const branches = branchesQ.data?.data ?? [];

  return (
    <div className="mx-auto max-w-5xl">
      <SettingsNav />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Users &amp; Counter Logins</h1>
          <p className="text-sm text-muted">
            Create separate Owner/Admin and Counter Staff logins, assign roles/branches and manage PINs
          </p>
        </div>
        {canManage && (
          <Button onClick={() => setShowCreate((v) => !v)}>
            {showCreate ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            {showCreate ? 'Cancel' : 'New staff / counter login'}
          </Button>
        )}
      </div>

      {showCreate && (
        <Card className="mb-4 p-4">
          <CreateStaffForm
            roles={roles}
            branches={branches}
            submitting={createMut.isPending}
            error={createMut.error ? (createMut.error as Error).message : null}
            onSubmit={(body) => createMut.mutate(body)}
          />
        </Card>
      )}

      {pinModalUser && (
        <Card className="mb-4 border-primary/40 p-4">
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              pinMut.mutate({ id: pinModalUser.id, pin: newPin });
            }}
          >
            <div className="flex-1 min-w-52">
              <Label htmlFor="set-pin">Set Counter PIN for {pinModalUser.fullName} (4–6 digits)</Label>
              <Input
                id="set-pin"
                required
                minLength={4}
                maxLength={6}
                value={newPin}
                onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="e.g. 2468"
              />
            </div>
            <Button type="submit" disabled={pinMut.isPending || newPin.length < 4}>Save PIN</Button>
            <Button variant="outline" onClick={() => setPinModalUser(null)}>Cancel</Button>
            {pinMut.error && <p className="w-full text-xs text-red-500">{(pinMut.error as Error).message}</p>}
          </form>
        </Card>
      )}

      {pwModalUser && (
        <Card className="mb-4 border-primary/40 p-4">
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              pwMut.mutate({ id: pwModalUser.id, password: newPassword });
            }}
          >
            <div className="flex-1 min-w-60">
              <Label htmlFor="set-pw">New password for {pwModalUser.fullName} (min 10 chars, letter + number)</Label>
              <Input
                id="set-pw"
                type="password"
                required
                minLength={10}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={pwMut.isPending || newPassword.length < 10}>Update password</Button>
            <Button variant="outline" onClick={() => setPwModalUser(null)}>Cancel</Button>
            {pwMut.error && <p className="w-full text-xs text-red-500">{(pwMut.error as Error).message}</p>}
          </form>
        </Card>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Staff member</th>
                <th className="px-4 py-2 font-medium">Role</th>
                <th className="px-4 py-2 font-medium">Status</th>
                {canManage && <th className="px-4 py-2 text-right font-medium">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {usersQ.isLoading && (
                <tr><td colSpan={4} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>
              )}
              {users.map((u) => {
                const locked = Boolean(u.lockedUntil && new Date(u.lockedUntil).getTime() > Date.now());
                return (
                  <tr key={u.id} className="border-b border-border/60">
                    <td className="px-4 py-2">
                      <div className="font-medium">{u.fullName}</div>
                      <div className="text-xs text-muted">{u.email}{u.phone ? ` · ${u.phone}` : ''}</div>
                    </td>
                    <td className="px-4 py-2">
                      <div className="flex flex-wrap gap-1">
                        {(u.roles ?? []).map((r) => (
                          <Badge key={`${u.id}-${r.id}-${r.branchId ?? 'all'}`}>
                            {r.name}{r.branchId ? ' (branch)' : ''}
                          </Badge>
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-2">
                      {locked ? (
                        <Badge className="border-red-300 text-red-600">Locked</Badge>
                      ) : u.isActive ? (
                        <Badge className="border-emerald-300 text-emerald-600">Active</Badge>
                      ) : (
                        <Badge className="border-amber-300 text-amber-600">Disabled</Badge>
                      )}
                    </td>
                    {canManage && (
                      <td className="px-4 py-2 text-right">
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="outline" onClick={() => { setPinModalUser(u); setPwModalUser(null); setNewPin(''); }}>
                            <KeyRound className="h-3.5 w-3.5" /> PIN
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => { setPwModalUser(u); setPinModalUser(null); setNewPassword(''); }}>
                            Password
                          </Button>
                          {locked && (
                            <Button size="sm" variant="outline" onClick={() => unlockMut.mutate(u.id)}>
                              <LockOpen className="h-3.5 w-3.5" /> Unlock
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => toggleActiveMut.mutate({ id: u.id, isActive: !u.isActive })}
                            title={u.isActive ? 'Deactivate login' : 'Reactivate login'}
                          >
                            {u.isActive ? (
                              <ShieldBan className="h-4 w-4 text-red-500" />
                            ) : (
                              <ShieldCheck className="h-4 w-4 text-emerald-600" />
                            )}
                          </Button>
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function CreateStaffForm({ roles, branches, submitting, error, onSubmit }: {
  roles: RoleRow[];
  branches: Branch[];
  submitting: boolean;
  error: string | null;
  onSubmit: (body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const defaultCashierRoleId = roles.find((r) => r.key === 'cashier')?.id ?? roles[0]?.id ?? '';
  const [form, setForm] = useState({
    fullName: '',
    email: '',
    phone: '',
    password: '',
    pin: '',
    roleId: '',
    branchId: '',
  });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const selectedRoleId = form.roleId || defaultCashierRoleId;

  return (
    <form
      className="grid grid-cols-1 gap-3 sm:grid-cols-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({
          fullName: form.fullName,
          email: form.email,
          phone: form.phone || undefined,
          password: form.password || undefined,
          pin: form.pin || undefined,
          roles: selectedRoleId
            ? [{ roleId: selectedRoleId, branchId: form.branchId || null }]
            : [],
        });
      }}
    >
      <div>
        <Label htmlFor="nu-name">Full name</Label>
        <Input id="nu-name" required minLength={3} value={form.fullName} onChange={(e) => set('fullName', e.target.value)} placeholder="e.g. Counter 2 Staff" />
      </div>
      <div>
        <Label htmlFor="nu-email">Login email</Label>
        <Input id="nu-email" type="email" required value={form.email} onChange={(e) => set('email', e.target.value)} placeholder="counter2@wlperera.lk" />
      </div>
      <div>
        <Label htmlFor="nu-phone">Phone (optional)</Label>
        <Input id="nu-phone" value={form.phone} onChange={(e) => set('phone', e.target.value)} placeholder="+94 77 ..." />
      </div>
      <div>
        <Label htmlFor="nu-pw">Password (min 10 chars, letter + number)</Label>
        <Input id="nu-pw" type="password" required minLength={10} value={form.password} onChange={(e) => set('password', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="nu-pin">Counter PIN (4–6 digits, optional)</Label>
        <Input id="nu-pin" value={form.pin} onChange={(e) => set('pin', e.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="e.g. 2580" />
      </div>
      <div>
        <Label htmlFor="nu-role">Access role</Label>
        <select
          id="nu-role"
          value={selectedRoleId}
          onChange={(e) => set('roleId', e.target.value)}
          className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
        >
          {roles.map((r) => (
            <option key={r.id} value={r.id}>{r.name}</option>
          ))}
        </select>
      </div>
      <div>
        <Label htmlFor="nu-branch">Branch scope</Label>
        <select
          id="nu-branch"
          value={form.branchId}
          onChange={(e) => set('branchId', e.target.value)}
          className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
        >
          <option value="">All branches</option>
          {branches.map((b) => (
            <option key={b.id} value={b.id}>{b.code} — {b.name}</option>
          ))}
        </select>
      </div>
      <div className="sm:col-span-2 flex items-end justify-end">
        <Button type="submit" disabled={submitting}>{submitting ? 'Creating…' : 'Create login'}</Button>
      </div>
      {error && <p className="col-span-full text-xs text-red-500">{error}</p>}
    </form>
  );
}
