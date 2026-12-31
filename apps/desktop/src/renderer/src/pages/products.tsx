import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Pencil, Plus, Scale, Trash2, Upload, X } from 'lucide-react';
import { api, API_URL, getAccessToken } from '@/api/client';
import { useAuthStore } from '@/stores/auth-store';
import { formatMoney } from '@hinton/shared-utils';
import { Badge, Button, Card, Input, Label, Skeleton } from '@/components/ui';

interface ProductRow {
  id: string;
  sku: string;
  barcode: string | null;
  name: string;
  categoryId: string | null;
  brandId: string | null;
  unitId: string;
  categoryName: string | null;
  brandName: string | null;
  retailPrice: string;
  wholesalePrice: string;
  contractorPrice: string;
  minSellPrice: string;
  purchasePrice?: string;
  landedCost?: string;
  taxRate: string;
  minStockLevel: string;
  reorderQty: string;
  isActive: boolean;
  availableQty: string;
  unitAbbr: string;
}

interface RefData {
  categories: Array<{ id: string; name: string }>;
  units: Array<{ id: string; name: string; abbreviation: string }>;
  brands: Array<{ id: string; name: string }>;
}

interface UnitConversionRow {
  id: string;
  productName: string | null;
  fromUnitName: string;
  fromUnitAbbr: string;
  toUnitName: string;
  toUnitAbbr: string;
  factor: string;
}

/** Phase 2 complete — Products CRUD, CSV import/export and unit conversions. */
export function ProductsPage(): React.JSX.Element {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [panel, setPanel] = useState<'none' | 'create' | 'edit' | 'import' | 'conversions'>('none');
  const [editing, setEditing] = useState<ProductRow | null>(null);
  const [importSummary, setImportSummary] = useState<string | null>(null);

  const { hasPermission } = useAuthStore();
  const canSeeCosts = hasPermission('products.cost.view');
  const canWrite = hasPermission('products.write');
  const canImport = hasPermission('products.import');
  const queryClient = useQueryClient();

  const { data, isLoading } = useQuery({
    queryKey: ['products', query],
    queryFn: () => api<ProductRow[]>(`/products?search=${encodeURIComponent(query)}&pageSize=200`),
  });

  const refQ = useQuery({
    queryKey: ['products', 'reference'],
    queryFn: () => api<RefData>('/products/reference'),
    enabled: panel === 'create' || panel === 'edit' || panel === 'conversions',
  });

  const convQ = useQuery({
    queryKey: ['products', 'unit-conversions'],
    queryFn: () => api<UnitConversionRow[]>('/products/unit-conversions'),
    enabled: panel === 'conversions',
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['products'] });
    void queryClient.invalidateQueries({ queryKey: ['pos-catalog'] });
  };

  const saveMut = useMutation({
    mutationFn: ({ id, body }: { id?: string; body: Record<string, unknown> }) =>
      id ? api(`/products/${id}`, { method: 'PATCH', body }) : api('/products', { method: 'POST', body }),
    onSuccess: () => {
      setPanel('none');
      setEditing(null);
      invalidate();
    },
  });

  const importMut = useMutation({
    mutationFn: (csv: string) =>
      api<{ created: number; updated: number; skipped: number; errors: string[] }>('/products/import', {
        method: 'POST',
        body: { csv },
      }),
    onSuccess: (res) => {
      const d = res.data;
      setImportSummary(
        `Imported: ${d.created} created, ${d.updated} updated, ${d.skipped} skipped.${d.errors.length ? ` First issue: ${d.errors[0]}` : ''}`,
      );
      invalidate();
    },
  });

  const addConvMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/products/unit-conversions', { method: 'POST', body }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['products', 'unit-conversions'] }),
  });

  const delConvMut = useMutation({
    mutationFn: (id: string) => api(`/products/unit-conversions/${id}`, { method: 'DELETE' }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['products', 'unit-conversions'] }),
  });

  const exportCsv = async () => {
    const token = getAccessToken();
    const res = await fetch(`${API_URL}/products/export`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const text = await res.text();
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'hinton-products.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const products = data?.data ?? [];

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Products</h1>
          <p className="text-sm text-muted">
            {products.length} products · LKR pricing{canSeeCosts ? ' · costs visible' : ''}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && setQuery(search)}
            placeholder="Search name, SKU or barcode…"
            className="w-60"
            aria-label="Search products"
          />
          <Button variant="outline" size="sm" onClick={() => setQuery(search)}>Search</Button>
          <Button variant="outline" size="sm" onClick={() => setPanel((p) => (p === 'conversions' ? 'none' : 'conversions'))}>
            <Scale className="h-4 w-4" /> Units
          </Button>
          <Button variant="outline" size="sm" onClick={() => void exportCsv()}>
            <Download className="h-4 w-4" /> Export CSV
          </Button>
          {canImport && (
            <Button variant="outline" size="sm" onClick={() => { setImportSummary(null); setPanel((p) => (p === 'import' ? 'none' : 'import')); }}>
              <Upload className="h-4 w-4" /> Import CSV
            </Button>
          )}
          {canWrite && (
            <Button size="sm" onClick={() => { setEditing(null); setPanel((p) => (p === 'create' ? 'none' : 'create')); }}>
              {panel === 'create' ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {panel === 'create' ? 'Cancel' : 'New product'}
            </Button>
          )}
        </div>
      </div>

      {(panel === 'create' || (panel === 'edit' && editing)) && (
        <Card className="p-4">
          <ProductForm
            initial={panel === 'edit' ? editing : null}
            refData={refQ.data?.data}
            canSeeCosts={canSeeCosts}
            submitting={saveMut.isPending}
            error={saveMut.error ? (saveMut.error as Error).message : null}
            onCancel={() => { setPanel('none'); setEditing(null); }}
            onSubmit={(body) => saveMut.mutate({ id: panel === 'edit' ? editing?.id : undefined, body })}
          />
        </Card>
      )}

      {panel === 'import' && (
        <Card className="p-4">
          <CsvImportPanel
            submitting={importMut.isPending}
            summary={importSummary}
            error={importMut.error ? (importMut.error as Error).message : null}
            onSubmit={(csv) => importMut.mutate(csv)}
          />
        </Card>
      )}

      {panel === 'conversions' && (
        <Card className="p-4">
          <UnitConversionsPanel
            units={refQ.data?.data.units ?? []}
            products={products}
            conversions={convQ.data?.data ?? []}
            canWrite={canWrite}
            submitting={addConvMut.isPending}
            error={addConvMut.error ? (addConvMut.error as Error).message : null}
            onAdd={(body) => addConvMut.mutate(body)}
            onDelete={(id) => delConvMut.mutate(id)}
          />
        </Card>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">SKU</th>
                <th className="px-4 py-2 font-medium">Product</th>
                <th className="px-4 py-2 font-medium">Category</th>
                <th className="px-4 py-2 text-right font-medium">Retail</th>
                <th className="px-4 py-2 text-right font-medium">Wholesale</th>
                <th className="px-4 py-2 text-right font-medium">Contractor</th>
                {canSeeCosts && <th className="px-4 py-2 text-right font-medium">Landed cost</th>}
                <th className="px-4 py-2 text-right font-medium">Stock</th>
                {canWrite && <th className="px-4 py-2 text-right font-medium">Edit</th>}
              </tr>
            </thead>
            <tbody>
              {isLoading && (
                <tr><td colSpan={9} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>
              )}
              {products.map((p) => (
                <tr key={p.id} className="border-b border-border/60 hover:bg-background/50">
                  <td className="px-4 py-2 font-mono text-xs">{p.sku}</td>
                  <td className="px-4 py-2">
                    <div className="font-medium">{p.name}</div>
                    <div className="text-xs text-muted">{p.brandName ?? '—'}{p.barcode ? ` · ${p.barcode}` : ''}</div>
                  </td>
                  <td className="px-4 py-2 text-muted">{p.categoryName ?? '—'}</td>
                  <td className="px-4 py-2 text-right">{formatMoney(p.retailPrice)}</td>
                  <td className="px-4 py-2 text-right">{formatMoney(p.wholesalePrice)}</td>
                  <td className="px-4 py-2 text-right">{formatMoney(p.contractorPrice)}</td>
                  {canSeeCosts && (
                    <td className="px-4 py-2 text-right text-muted">
                      {p.landedCost ? formatMoney(p.landedCost) : '—'}
                    </td>
                  )}
                  <td className="px-4 py-2 text-right">
                    <Badge className={Number(p.availableQty) <= 0 ? 'border-red-300 text-red-600' : ''}>
                      {p.availableQty} {p.unitAbbr}
                    </Badge>
                  </td>
                  {canWrite && (
                    <td className="px-4 py-2 text-right">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => { setEditing(p); setPanel('edit'); }}
                        aria-label={`Edit ${p.name}`}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
              {!isLoading && products.length === 0 && (
                <tr><td colSpan={9} className="px-4 py-8 text-center text-muted">No products match “{query}”.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function ProductForm({ initial, refData, canSeeCosts, submitting, error, onCancel, onSubmit }: {
  initial: ProductRow | null;
  refData: RefData | undefined;
  canSeeCosts: boolean;
  submitting: boolean;
  error: string | null;
  onCancel: () => void;
  onSubmit: (body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const [form, setForm] = useState({
    sku: initial?.sku ?? '',
    barcode: initial?.barcode ?? '',
    name: initial?.name ?? '',
    categoryId: initial?.categoryId ?? '',
    brandId: initial?.brandId ?? '',
    unitId: initial?.unitId ?? '',
    purchasePrice: initial?.purchasePrice ?? '0.00',
    landedCost: initial?.landedCost ?? '0.00',
    retailPrice: initial?.retailPrice ?? '',
    wholesalePrice: initial?.wholesalePrice ?? '',
    contractorPrice: initial?.contractorPrice ?? '',
    minSellPrice: initial?.minSellPrice ?? '0.00',
    taxRate: initial?.taxRate ?? '0',
    minStockLevel: initial?.minStockLevel ?? '0',
    reorderQty: initial?.reorderQty ?? '0',
  });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const num = (v: string) => v.replace(/[^\d.]/g, '');

  const units = refData?.units ?? [];
  const categories = refData?.categories ?? [];
  const brands = refData?.brands ?? [];

  return (
    <form
      className="grid grid-cols-1 gap-3 sm:grid-cols-4"
      onSubmit={(e) => {
        e.preventDefault();
        const base: Record<string, unknown> = {
          name: form.name,
          barcode: form.barcode || null,
          categoryId: form.categoryId || null,
          brandId: form.brandId || null,
          retailPrice: form.retailPrice,
          wholesalePrice: form.wholesalePrice || form.retailPrice,
          contractorPrice: form.contractorPrice || form.wholesalePrice || form.retailPrice,
          minSellPrice: form.minSellPrice || '0.00',
          taxRate: Number(form.taxRate) || 0,
          minStockLevel: form.minStockLevel || '0',
          reorderQty: form.reorderQty || '0',
        };
        if (canSeeCosts) {
          base.purchasePrice = form.purchasePrice || '0.00';
          base.landedCost = form.landedCost || form.purchasePrice || '0.00';
        }
        if (!initial) {
          base.sku = form.sku.toUpperCase();
          base.unitId = form.unitId || units[0]?.id;
          if (!canSeeCosts) {
            base.purchasePrice = '0.00';
            base.landedCost = '0.00';
          }
        }
        onSubmit(base);
      }}
    >
      <div className="col-span-full flex items-center justify-between">
        <h3 className="font-semibold">{initial ? `Edit ${initial.sku}` : 'New product'}</h3>
        <Button variant="ghost" size="icon" onClick={onCancel} aria-label="Close"><X className="h-4 w-4" /></Button>
      </div>
      <div>
        <Label htmlFor="p-sku">SKU</Label>
        <Input id="p-sku" required disabled={Boolean(initial)} value={form.sku} onChange={(e) => set('sku', e.target.value)} placeholder="CEM-50-INSEE" />
      </div>
      <div className="sm:col-span-2">
        <Label htmlFor="p-name">Product name</Label>
        <Input id="p-name" required minLength={3} value={form.name} onChange={(e) => set('name', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="p-bar">Barcode (6–14 digits)</Label>
        <Input id="p-bar" value={form.barcode} onChange={(e) => set('barcode', e.target.value.replace(/\D/g, '').slice(0, 14))} />
      </div>
      <div>
        <Label htmlFor="p-cat">Category</Label>
        <select id="p-cat" value={form.categoryId} onChange={(e) => set('categoryId', e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
          <option value="">Uncategorized</option>
          {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
      <div>
        <Label htmlFor="p-brand">Brand</Label>
        <select id="p-brand" value={form.brandId} onChange={(e) => set('brandId', e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
          <option value="">No brand</option>
          {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
      </div>
      <div>
        <Label htmlFor="p-unit">Base unit</Label>
        <select id="p-unit" disabled={Boolean(initial)} value={form.unitId || units[0]?.id || ''} onChange={(e) => set('unitId', e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
          {units.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.abbreviation})</option>)}
        </select>
      </div>
      <div>
        <Label htmlFor="p-tax">Tax rate (%)</Label>
        <Input id="p-tax" value={form.taxRate} onChange={(e) => set('taxRate', num(e.target.value))} />
      </div>
      <div>
        <Label htmlFor="p-ret">Retail price</Label>
        <Input id="p-ret" required value={form.retailPrice} onChange={(e) => set('retailPrice', num(e.target.value))} />
      </div>
      <div>
        <Label htmlFor="p-wh">Wholesale price</Label>
        <Input id="p-wh" value={form.wholesalePrice} onChange={(e) => set('wholesalePrice', num(e.target.value))} />
      </div>
      <div>
        <Label htmlFor="p-con">Contractor price</Label>
        <Input id="p-con" value={form.contractorPrice} onChange={(e) => set('contractorPrice', num(e.target.value))} />
      </div>
      <div>
        <Label htmlFor="p-min">Min sell price (floor)</Label>
        <Input id="p-min" value={form.minSellPrice} onChange={(e) => set('minSellPrice', num(e.target.value))} />
      </div>
      {canSeeCosts && (
        <>
          <div>
            <Label htmlFor="p-buy">Purchase price</Label>
            <Input id="p-buy" value={form.purchasePrice} onChange={(e) => set('purchasePrice', num(e.target.value))} />
          </div>
          <div>
            <Label htmlFor="p-land">Landed cost</Label>
            <Input id="p-land" value={form.landedCost} onChange={(e) => set('landedCost', num(e.target.value))} />
          </div>
        </>
      )}
      <div>
        <Label htmlFor="p-minstk">Min stock level</Label>
        <Input id="p-minstk" value={form.minStockLevel} onChange={(e) => set('minStockLevel', num(e.target.value))} />
      </div>
      <div>
        <Label htmlFor="p-reord">Reorder qty</Label>
        <Input id="p-reord" value={form.reorderQty} onChange={(e) => set('reorderQty', num(e.target.value))} />
      </div>
      {error && <p className="col-span-full text-xs text-red-500">{error}</p>}
      <div className="col-span-full flex justify-end gap-2">
        <Button variant="outline" onClick={onCancel}>Cancel</Button>
        <Button type="submit" disabled={submitting}>{submitting ? 'Saving…' : 'Save product'}</Button>
      </div>
    </form>
  );
}

function CsvImportPanel({ submitting, summary, error, onSubmit }: {
  submitting: boolean;
  summary: string | null;
  error: string | null;
  onSubmit: (csv: string) => void;
}): React.JSX.Element {
  const [csv, setCsv] = useState(
    'sku,name,category,brand,unit,retail_price,wholesale_price,contractor_price,min_sell_price,purchase_price,landed_cost,min_stock_level\n',
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold">Bulk CSV Import</h3>
          <p className="text-xs text-muted">Upload a CSV exported from Excel/Hinton or paste rows below (upserts by SKU).</p>
        </div>
        <input
          type="file"
          accept=".csv,text/csv"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            void file.text().then(setCsv);
          }}
          className="text-xs"
        />
      </div>
      <textarea
        value={csv}
        onChange={(e) => setCsv(e.target.value)}
        rows={6}
        className="w-full rounded-md border border-border bg-background p-2 font-mono text-xs"
      />
      {summary && <p className="text-xs text-emerald-600">{summary}</p>}
      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex justify-end">
        <Button onClick={() => onSubmit(csv)} disabled={submitting || csv.trim().length < 10}>
          {submitting ? 'Importing…' : 'Run CSV import'}
        </Button>
      </div>
    </div>
  );
}

function UnitConversionsPanel({ units, products, conversions, canWrite, submitting, error, onAdd, onDelete }: {
  units: Array<{ id: string; name: string; abbreviation: string }>;
  products: ProductRow[];
  conversions: UnitConversionRow[];
  canWrite: boolean;
  submitting: boolean;
  error: string | null;
  onAdd: (body: Record<string, unknown>) => void;
  onDelete: (id: string) => void;
}): React.JSX.Element {
  const [fromUnitId, setFromUnitId] = useState('');
  const [toUnitId, setToUnitId] = useState('');
  const [productId, setProductId] = useState('');
  const [factor, setFactor] = useState('10');

  return (
    <div className="flex flex-col gap-3">
      <h3 className="font-semibold">Unit Conversions (e.g. 1 Box = 100 pcs, 1 Bag = 50 kg)</h3>
      {canWrite && (
        <form
          className="grid grid-cols-1 gap-2 sm:grid-cols-5"
          onSubmit={(e) => {
            e.preventDefault();
            onAdd({
              productId: productId || null,
              fromUnitId: fromUnitId || units[0]?.id,
              toUnitId: toUnitId || units[1]?.id,
              factor,
            });
          }}
        >
          <select value={fromUnitId || units[0]?.id || ''} onChange={(e) => setFromUnitId(e.target.value)} className="h-9 rounded-md border border-border bg-card px-2 text-sm">
            {units.map((u) => <option key={u.id} value={u.id}>1 {u.name} ({u.abbreviation})</option>)}
          </select>
          <Input value={factor} onChange={(e) => setFactor(e.target.value.replace(/[^\d.]/g, ''))} placeholder="Factor (e.g. 50)" />
          <select value={toUnitId || units[1]?.id || ''} onChange={(e) => setToUnitId(e.target.value)} className="h-9 rounded-md border border-border bg-card px-2 text-sm">
            {units.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.abbreviation})</option>)}
          </select>
          <select value={productId} onChange={(e) => setProductId(e.target.value)} className="h-9 rounded-md border border-border bg-card px-2 text-sm">
            <option value="">All products (global)</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <Button type="submit" disabled={submitting}>Add rule</Button>
        </form>
      )}
      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="divide-y divide-border/60 text-sm">
        {conversions.map((c) => (
          <div key={c.id} className="flex items-center justify-between py-1.5">
            <span>
              <strong>1 {c.fromUnitName}</strong> = <strong>{c.factor} {c.toUnitName}</strong>
              <span className="ml-2 text-xs text-muted">{c.productName ? `(${c.productName})` : '(Global)'}</span>
            </span>
            {canWrite && (
              <Button size="sm" variant="ghost" onClick={() => onDelete(c.id)} aria-label="Remove conversion">
                <Trash2 className="h-3.5 w-3.5 text-red-500" />
              </Button>
            )}
          </div>
        ))}
        {conversions.length === 0 && <p className="py-2 text-xs text-muted">No unit conversions defined yet.</p>}
      </div>
    </div>
  );
}
