import { create } from 'zustand';
import type { AuthMe } from '@hinton/shared-types';
import { setAccessToken } from '@/api/client';

interface AuthState {
  status: 'restoring' | 'authenticated' | 'unauthenticated';
  me: AuthMe | null;
  setAuthenticated: (me: AuthMe) => void;
  setRestoring: () => void;
  setUnauthenticated: () => void;
  hasPermission: (permission: string) => boolean;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  status: 'restoring',
  me: null,
  setAuthenticated: (me) => set({ me, status: 'authenticated' }),
  setRestoring: () => set({ status: 'restoring' }),
  setUnauthenticated: () => {
    setAccessToken(null);
    set({ me: null, status: 'unauthenticated' });
  },
  hasPermission: (permission) => {
    const { me } = get();
    if (!me) return false;
    return me.permissions.includes(permission);
  },
}));
