import { api } from '@/api/client';

// The products API caps each response at 500 rows. Keep the full list for
// local filtering and limit simultaneous requests on larger catalogs.
export async function loadActiveProducts<T>() {
  const fetchPage = (page: number) =>
    api<T[]>(`/products?pageSize=500&activeOnly=true&page=${page}`);
  const first = await fetchPage(1);
  const totalPages = first.meta?.pagination?.totalPages ?? 1;
  const data = [...first.data];
  for (let page = 2; page <= totalPages; page += 4) {
    const pages = await Promise.all(
      Array.from({ length: Math.min(4, totalPages - page + 1) }, (_, i) => fetchPage(page + i)),
    );
    for (const result of pages) data.push(...result.data);
  }
  return { data };
}
