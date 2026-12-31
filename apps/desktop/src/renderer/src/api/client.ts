/**
 * Backend API client.
 *
 * - The access token lives ONLY in memory (Zustand store); the refresh token
 *   is persisted by the Electron main process via safeStorage.
 * - On 401 the client attempts exactly ONE refresh rotation through the
 *   main-process-stored refresh token, then retries the original request.
 *   Failure of that refresh = logout.
 */

import type { HintonBridge } from '../../../preload/index';

export const API_URL =
  (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:4000/api/v1';

/**
 * The typed preload bridge exists only inside the Electron app. In a plain
 * browser (dev preview, Playwright tests) it is absent — fall back to an
 * in-memory session store so the UI still works; refresh tokens simply do
 * not survive a reload there. Electron always uses safeStorage.
 */
const bridge: HintonBridge | null =
  typeof window !== 'undefined' && 'hinton' in window
    ? (window as unknown as { hinton: HintonBridge }).hinton
    : null;

const memoryRefresh: { token: string | null } = { token: null };

export const tokenStore = {
  async save(token: string): Promise<void> {
    if (bridge) await bridge.auth.saveRefreshToken(token);
    else memoryRefresh.token = token;
  },
  async load(): Promise<string | null> {
    return bridge ? await bridge.auth.loadRefreshToken() : memoryRefresh.token;
  },
  async clear(): Promise<void> {
    if (bridge) await bridge.auth.clearRefreshToken();
    else memoryRefresh.token = null;
  },
};

export class ApiRequestError extends Error {
  code: string;
  status: number;
  requestId?: string;
  details?: Array<{ path?: string; message: string }>;

  constructor(status: number, code: string, message: string, requestId?: string, details?: Array<{ path?: string; message: string }>) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }
}

interface ApiEnvelope<T> {
  data: T;
  meta?: {
    pagination?: { page: number; pageSize: number; total: number; totalPages: number };
    unreadCount?: number;
    llmNarration?: boolean;
  };
}

let accessToken: string | null = null;

export function setAccessToken(token: string | null): void {
  accessToken = token;
}

export function getAccessToken(): string | null {
  return accessToken;
}

async function doRefresh(): Promise<{ accessToken: string; refreshToken: string } | null> {
  const stored = await tokenStore.load();
  if (!stored) return null;
  const res = await fetch(`${API_URL}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: stored }),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as ApiEnvelope<{ accessToken: string; refreshToken: string }>;
  await tokenStore.save(body.data.refreshToken);
  return body.data;
}

export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; retry?: boolean; headers?: Record<string, string> } = {},
): Promise<ApiEnvelope<T>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...options.headers,
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiRequestError(0, 'NETWORK', 'Cannot reach the Hinton server');
  }

  if (res.status === 401 && options.retry !== false) {
    const refreshed = await doRefresh();
    if (refreshed) {
      setAccessToken(refreshed.accessToken);
      return api<T>(path, { ...options, retry: false });
    }
  }

  if (!res.ok) {
    let code = 'INTERNAL';
    let message = 'Request failed';
    let requestId: string | undefined;
    let details: Array<{ path?: string; message: string }> | undefined;
    try {
      const errBody = (await res.json()) as {
        error?: { code?: string; message?: string; requestId?: string; details?: typeof details };
      };
      code = errBody.error?.code ?? code;
      message = errBody.error?.message ?? message;
      requestId = errBody.error?.requestId;
      details = errBody.error?.details;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiRequestError(res.status, code, message, requestId, details);
  }

  return (await res.json()) as ApiEnvelope<T>;
}

export const apiHealth = async (): Promise<boolean> => {
  try {
    const res = await fetch(`${API_URL.replace(/\/api\/v1$/, '')}/health`);
    return res.ok;
  } catch {
    return false;
  }
};

export const apiUrl = API_URL;
