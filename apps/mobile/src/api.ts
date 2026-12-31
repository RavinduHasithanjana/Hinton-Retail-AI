export type Me = {
  user: { fullName: string; roles: { branchId: string | null }[] };
  organization: { name: string };
  permissions: string[];
};
export type Warehouse = {
  id: string;
  branchId: string;
  branchName: string;
  name: string;
  code: string;
};
export type Product = {
  id: string;
  name: string;
  sku: string;
  barcode: string | null;
  unitAbbr: string;
  purchasePrice?: string;
  retailPrice: string;
  wholesalePrice: string;
  contractorPrice: string;
  minSellPrice: string;
};
export type Supplier = { id: string; name: string; code: string };
export type Receipt = {
  id: string;
  grnNo: string;
  supplierName: string;
  notes: string | null;
  receivedAt: string;
  warehouseId: string;
  itemsTotal: string;
  items?: { productName: string; qty: string; unitCost: string; lineTotal: string }[];
};
export type Scan = {
  supplier: string;
  reference: string;
  total: string;
  items: { name: string; qty: string; unitCost: string }[];
};
type Tokens = { accessToken: string; refreshToken: string };
type Envelope<T> = { data: T; meta?: { pagination: { totalPages: number } } };
let tokens: Tokens | undefined;
let refreshing: Promise<void> | undefined;
export function clearSession() {
  tokens = undefined;
}
async function send<T>(
  path: string,
  body?: unknown,
  method = body ? 'POST' : 'GET',
  retry = true,
): Promise<Envelope<T>> {
  const current = tokens;
  const headers: Record<string, string> = {};
  if (current) headers.Authorization = 'Bearer ' + current.accessToken;
  if (body) headers['Content-Type'] = body instanceof Blob ? 'image/jpeg' : 'application/json';
  const response = await fetch('/api/v1' + path, {
    method,
    headers,
    cache: 'no-store',
    body: body instanceof Blob ? body : JSON.stringify(body),
  });
  if (response.status === 401 && current && retry) {
    if (tokens === current) {
      refreshing ??= send<Tokens>(
        '/auth/refresh',
        { refreshToken: current.refreshToken },
        'POST',
        false,
      )
        .then((r) => {
          if (tokens === current) tokens = r.data;
        })
        .catch(() => {
          if (tokens === current) {
            clearSession();
            window.dispatchEvent(new Event('session-ended'));
          }
          throw Error('Session ended. Sign in again.');
        })
        .finally(() => {
          refreshing = undefined;
        });
      await refreshing;
    }
    if (tokens) return send<T>(path, body, method, false);
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || !result)
    throw Error(
      result?.error?.message || 'Cannot reach Hinton. Check the connection and try again.',
    );
  return result;
}
export async function api<T>(path: string, body?: unknown, method?: string) {
  return (await send<T>(path, body, method)).data;
}
export async function login(body: unknown) {
  tokens = await api<Tokens>('/auth/login', body);
  return api<Me>('/auth/me');
}
export async function list<T>(path: string) {
  const result: T[] = [];
  let page = 1;
  while (true) {
    const response = await send<T[]>(path + (path.includes('?') ? '&' : '?') + 'page=' + page);
    result.push(...response.data);
    if (page >= (response.meta?.pagination.totalPages ?? 1)) return result;
    page++;
  }
}
export const money = (amount: string | number) =>
  Number(amount).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const message = (e: unknown) =>
  e instanceof Error ? e.message : 'Unable to complete this action.';
export async function photo(file: File) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 2200 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = image.width * scale;
    canvas.height = image.height * scale;
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) =>
          blob && blob.size < 4194304 ? resolve(blob) : reject(Error('Try a smaller photo.')),
        'image/jpeg',
        0.88,
      ),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}
