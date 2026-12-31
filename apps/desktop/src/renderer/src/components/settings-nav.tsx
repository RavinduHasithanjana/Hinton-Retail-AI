import { NavLink } from 'react-router-dom';
import { useAuthStore } from '@/stores/auth-store';
import { cn } from '@/utils/cn';

/** Sub-navigation shared across Settings pages (Profile, Sessions, Users & Staff). */
export function SettingsNav(): React.JSX.Element {
  const { hasPermission } = useAuthStore();
  const canReadUsers = hasPermission('users.read');

  const tabs = [
    { to: '/settings/profile', label: 'Profile', show: true },
    { to: '/settings/sessions', label: 'Sessions', show: true },
    { to: '/settings/users', label: 'Users & Counter Logins', show: canReadUsers },
  ];

  return (
    <div className="mb-4 flex flex-wrap gap-1 border-b border-border pb-2">
      {tabs
        .filter((t) => t.show)
        .map((t) => (
          <NavLink
            key={t.to}
            to={t.to}
            className={({ isActive }) =>
              cn(
                'rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
                isActive ? 'bg-primary text-white' : 'text-muted hover:bg-card hover:text-foreground',
              )
            }
          >
            {t.label}
          </NavLink>
        ))}
    </div>
  );
}
