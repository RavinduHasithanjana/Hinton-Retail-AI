import { api, apiUrl, setAccessToken, tokenStore } from '@/api/client';
import type { LoginResponse, AuthMe } from '@hinton/shared-types';

export async function loginWithPassword(payload: {
  organizationSlug: string;
  email: string;
  password: string;
}): Promise<LoginResponse> {
  const { data } = await api<LoginResponse>('/auth/login', {
    method: 'POST',
    body: payload,
    retry: false,
  });
  await persistSession(data);
  return data;
}

export async function loginWithPin(payload: {
  deviceKey: string;
  pin: string;
}): Promise<LoginResponse> {
  const { data } = await api<LoginResponse>('/auth/pin/login', {
    method: 'POST',
    body: payload,
    retry: false,
  });
  await persistSession(data);
  return data;
}

export async function registerOrganization(payload: {
  organizationName: string;
  slug: string;
  fullName: string;
  email: string;
  password: string;
  phone?: string;
  branchName?: string;
  branchCode?: string;
}): Promise<LoginResponse> {
  const { data } = await api<LoginResponse>('/auth/register', {
    method: 'POST',
    body: payload,
    retry: false,
  });
  await persistSession(data);
  return data;
}

async function persistSession(session: LoginResponse): Promise<void> {
  setAccessToken(session.accessToken);
  await tokenStore.save(session.refreshToken);
}

export async function fetchMe(): Promise<AuthMe> {
  const { data } = await api<AuthMe>('/auth/me');
  return data;
}

export async function logout(): Promise<void> {
  try {
    await api('/auth/logout', { method: 'POST', retry: false });
  } finally {
    setAccessToken(null);
    await tokenStore.clear();
  }
}

/** Boot-time re-auth: rotate the stored refresh token into a fresh access token. */
export async function restoreSession(): Promise<AuthMe | null> {
  try {
    const stored = await tokenStore.load();
    if (!stored) return null;
    const res = await fetch(`${apiUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: stored }),
    });
    if (!res.ok) {
      await tokenStore.clear();
      return null;
    }
    const body = (await res.json()) as { data: { accessToken: string; refreshToken: string } };
    await tokenStore.save(body.data.refreshToken);
    setAccessToken(body.data.accessToken);
    return await fetchMe();
  } catch {
    return null;
  }
}
