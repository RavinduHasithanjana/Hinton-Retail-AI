import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import { HardHat, KeyRound, Loader2, User } from 'lucide-react';
import type { z } from 'zod';
import { loginSchema } from '@hinton/validation';
import { fetchMe, loginWithPassword, loginWithPin } from '@/api/auth-api';
import { useAuthStore } from '@/stores/auth-store';
import { Button, Card, Input, Label } from '@/components/ui';

type LoginForm = z.input<typeof loginSchema>;
type LoginMode = 'password' | 'pin';

const DEVICE_STORAGE_KEY = 'hinton_terminal_device_key';

function zodResolve(schema: typeof loginSchema) {
  return async (values: LoginForm) => {
    const result = schema.safeParse(values);
    if (result.success) return { values: result.data, errors: {} };
    const errors: Record<string, { type: string; message: string }> = {};
    for (const issue of result.error.issues) {
      const key = issue.path[0];
      if (typeof key === 'string' && !errors[key]) {
        errors[key] = { type: issue.code, message: issue.message };
      }
    }
    return { values: {}, errors };
  };
}

export function LoginPage(): React.JSX.Element {
  const navigate = useNavigate();
  const setAuthenticated = useAuthStore((s) => s.setAuthenticated);
  const [mode, setMode] = useState<LoginMode>('password');
  const [serverError, setServerError] = useState<string | null>(null);

  // Counter PIN state
  const [deviceKey, setDeviceKey] = useState(
    () => localStorage.getItem(DEVICE_STORAGE_KEY) || 'wlperera-pos-terminal-01',
  );
  const [pin, setPin] = useState('');
  const [pinSubmitting, setPinSubmitting] = useState(false);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<LoginForm>({
    resolver: zodResolve(loginSchema),
    defaultValues: { organizationSlug: 'wl-perera', email: '', password: '' },
  });

  const landByRole = (permissions: string[]) => {
    // Owner / Manager / Accountant land on Dashboard; Counter / Cashier land directly on POS Billing.
    navigate(permissions.includes('dashboard.view') ? '/dashboard' : '/pos', { replace: true });
  };

  const onSubmitPassword = handleSubmit(async (values) => {
    setServerError(null);
    try {
      await loginWithPassword(values);
      const me = await fetchMe();
      setAuthenticated(me);
      landByRole(me.permissions);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ACCOUNT_LOCKED') {
        setServerError('Account temporarily locked. Try again later.');
      } else if (code === 'RATE_LIMITED') {
        setServerError('Too many attempts. Please wait.');
      } else {
        setServerError((err as Error).message || 'Login failed');
      }
    }
  });

  const onSubmitPin = async (e: React.FormEvent) => {
    e.preventDefault();
    setServerError(null);
    if (!deviceKey.trim() || !/^\d{4,6}$/.test(pin)) {
      setServerError('Enter a valid terminal key and 4–6 digit PIN.');
      return;
    }
    setPinSubmitting(true);
    try {
      localStorage.setItem(DEVICE_STORAGE_KEY, deviceKey.trim());
      await loginWithPin({ deviceKey: deviceKey.trim(), pin });
      const me = await fetchMe();
      setAuthenticated(me);
      landByRole(me.permissions);
    } catch (err) {
      setServerError((err as Error).message || 'PIN login failed');
    } finally {
      setPinSubmitting(false);
    }
  };

  return (
    <div className="flex h-full items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <div className="flex items-center gap-3 p-6 pb-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-md bg-primary/10">
            <HardHat className="h-5 w-5 text-primary" aria-hidden />
          </div>
          <div>
            <h1 className="text-lg font-semibold">Hinton Retail</h1>
            <p className="text-xs text-muted">Hardware POS &amp; ERP</p>
          </div>
        </div>

        {/* Mode switch: Admin/Staff Password vs Counter Quick PIN */}
        <div className="mx-6 mb-2 grid grid-cols-2 gap-1 rounded-md border border-border bg-background p-1">
          <button
            type="button"
            onClick={() => { setMode('password'); setServerError(null); }}
            className={`flex items-center justify-center gap-1.5 rounded px-2 py-1.5 text-xs font-medium transition-colors ${
              mode === 'password' ? 'bg-card text-foreground shadow-sm' : 'text-muted hover:text-foreground'
            }`}
          >
            <User className="h-3.5 w-3.5" aria-hidden /> Admin / Staff
          </button>
          <button
            type="button"
            onClick={() => { setMode('pin'); setServerError(null); }}
            className={`flex items-center justify-center gap-1.5 rounded px-2 py-1.5 text-xs font-medium transition-colors ${
              mode === 'pin' ? 'bg-card text-foreground shadow-sm' : 'text-muted hover:text-foreground'
            }`}
          >
            <KeyRound className="h-3.5 w-3.5" aria-hidden /> Counter PIN
          </button>
        </div>

        {mode === 'password' ? (
          <form onSubmit={onSubmitPassword} className="flex flex-col gap-4 p-6 pt-2" noValidate>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="organizationSlug">Organization</Label>
              <Input
                id="organizationSlug"
                placeholder="e.g. wl-perera"
                autoComplete="off"
                {...register('organizationSlug')}
              />
              {errors.organizationSlug && (
                <p className="text-xs text-red-500">{errors.organizationSlug.message}</p>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="email">Email</Label>
              <Input id="email" type="email" autoComplete="username" {...register('email')} />
              {errors.email && <p className="text-xs text-red-500">{errors.email.message}</p>}
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="password">Password</Label>
              <Input id="password" type="password" autoComplete="current-password" {...register('password')} />
              {errors.password && <p className="text-xs text-red-500">{errors.password.message}</p>}
            </div>

            {serverError && (
              <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                {serverError}
              </p>
            )}

            <Button type="submit" disabled={isSubmitting} className="mt-1">
              {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              Sign in
            </Button>
          </form>
        ) : (
          <form onSubmit={(e) => void onSubmitPin(e)} className="flex flex-col gap-4 p-6 pt-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="deviceKey">Counter terminal key</Label>
              <Input
                id="deviceKey"
                value={deviceKey}
                onChange={(e) => setDeviceKey(e.target.value)}
                placeholder="wlperera-pos-terminal-01"
                autoComplete="off"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="counterPin">Counter PIN (4–6 digits)</Label>
              <Input
                id="counterPin"
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="••••"
                className="text-center font-mono text-lg tracking-[0.4em]"
                autoFocus
              />
            </div>

            {serverError && (
              <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                {serverError}
              </p>
            )}

            <Button type="submit" disabled={pinSubmitting || pin.length < 4} className="mt-1">
              {pinSubmitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              Open counter POS
            </Button>
          </form>
        )}
      </Card>
    </div>
  );
}
