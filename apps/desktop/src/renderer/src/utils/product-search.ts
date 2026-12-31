import type { PosProduct } from '@/api/pos-api';

// Rank the whole catalog before limiting suggestions, preserving order within each group.
export function productSuggestions(products: PosProduct[], text: string): PosProduct[] {
  const query = text.trim().toLowerCase();
  if (!query) return [];
  const codes: PosProduct[] = [];
  const exact: PosProduct[] = [];
  const prefixes: PosProduct[] = [];
  const other: PosProduct[] = [];
  for (const product of products) {
    const name = product.name.toLowerCase();
    const sku = product.sku.toLowerCase();
    const barcode = product.barcode?.toLowerCase();
    if (sku === query || barcode === query) codes.push(product);
    else if (name === query) exact.push(product);
    else if (name.startsWith(query)) prefixes.push(product);
    else if (name.includes(query) || sku.includes(query) || barcode?.includes(query)) other.push(product);
  }
  return [...codes, ...exact, ...prefixes, ...other].slice(0, 15);
}
