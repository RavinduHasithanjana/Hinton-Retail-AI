import { useState, useEffect } from 'react';
import { ScanBarcode, Search, ChevronRight, Check } from 'lucide-react';
import { api, money, message, type Product, type Warehouse } from './api';

export function Finder({
  choose,
  initial = '',
}: {
  choose: (p: Product) => void;
  initial?: string;
}) {
  const [term, setTerm] = useState(initial),
    [rows, setRows] = useState<Product[]>([]),
    [status, setStatus] = useState(''),
    [page, setPage] = useState(1);
  const [scan, setScan] = useState('');
  useEffect(() => {
    let active = true;
    setStatus('Searching…');
    const timer = setTimeout(
      () =>
        api<Product[]>(
          '/products?pageSize=25&page=' + page + '&search=' + encodeURIComponent(term.trim()),
        )
          .then((rows) => {
            if (active) {
              setRows(rows);
              setStatus(rows.length ? '' : 'No matches. Try another name or SKU.');
            }
          })
          .catch((e) => {
            if (active) setStatus(message(e));
          }),
      250,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [term, page]);
  function change(text: string) {
    setTerm(text);
    setPage(1);
  }
  async function barcode(file: File) {
    const url = URL.createObjectURL(file);
    try {
      setScan('Reading barcode…');
      const { BrowserMultiFormatReader } = await import('@zxing/browser');
      const result = await new BrowserMultiFormatReader().decodeFromImageUrl(url);
      change(result.getText());
      setScan('');
    } catch {
      setScan('No barcode found. Try a closer photo or enter the number.');
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return (
    <>
      <div className="row">
        <div className="search">
          <Search size={19} />
          <input
            type="search"
            aria-label="Product search"
            placeholder="Name, SKU or barcode"
            value={term}
            onChange={(e) => change(e.target.value)}
          />
        </div>
        <label className="square" title="Scan barcode">
          <ScanBarcode />
          <input
            className="file"
            type="file"
            accept="image/*"
            capture="environment"
            aria-label="Scan barcode"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void barcode(f);
              e.target.value = '';
            }}
          />
        </label>
      </div>
      {scan && <p role="status">{scan}</p>}
      {status ? (
        <p role="status">{status}</p>
      ) : (
        <div className="list">
          {rows.map((p) => (
            <button key={p.id} className="entry" onClick={() => choose(p)}>
              <span>
                {p.name}
                <small>
                  {p.sku} · LKR {money(p.retailPrice)} / {p.unitAbbr}
                </small>
              </span>
              <ChevronRight />
            </button>
          ))}
        </div>
      )}
      <div className="row">
        {page > 1 && <button onClick={() => setPage(page - 1)}>Previous</button>}
        {!status && rows.length === 25 && <button onClick={() => setPage(page + 1)}>Next</button>}
      </div>
    </>
  );
}

const prices = {
  retailPrice: 'Retail',
  wholesalePrice: 'Wholesale',
  contractorPrice: 'Contractor',
  minSellPrice: 'Minimum sale',
  purchasePrice: 'Purchase',
};
export function ProductView({
  product,
  warehouse,
  can,
}: {
  product: Product;
  warehouse: Warehouse;
  can: (key: string) => boolean;
}) {
  const [qty, setQty] = useState<string>(),
    [count, setCount] = useState(''),
    [reason, setReason] = useState('');
  const [values, setValues] = useState(product),
    [original, setOriginal] = useState(product);
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(''),
    [error, setError] = useState('');
  useEffect(() => {
    api<{ qtyOnHand: string }[]>(
      '/inventory/balances?productId=' + product.id + '&warehouseId=' + warehouse.id,
    )
      .then((rows) => setQty(rows[0]?.qtyOnHand ?? '0'))
      .catch((e) => setError(message(e)));
  }, [product, warehouse]);
  async function save(stock: boolean) {
    setNotice('');
    setError('');
    const patch = Object.fromEntries(
      (Object.keys(prices) as (keyof typeof prices)[])
        .filter((k) => values[k] !== original[k])
        .map((k) => [k, values[k]]),
    );
    if (!stock && !Object.keys(patch).length) return setNotice('Prices are already up to date.');
    if (
      !confirm(
        stock
          ? 'Set ' +
              product.name +
              ' in ' +
              warehouse.name +
              ' to ' +
              count +
              ' ' +
              product.unitAbbr +
              '?'
          : 'Update these prices for all branches?',
      )
    )
      return;
    setBusy(true);
    try {
      if (stock) {
        const res = await api<{ qtyAfter: string }>('/inventory/adjustments', {
          productId: product.id,
          warehouseId: warehouse.id,
          newQty: count,
          reason: reason.trim(),
          expectedQty: qty,
        });
        setQty(res.qtyAfter);
        setCount('');
        setReason('');
        setNotice('Stock updated.');
      } else {
        await api('/products/' + product.id, patch, 'PATCH');
        setOriginal(values);
        setNotice('Prices saved.');
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="panel">
        <small>{product.sku}</small>
        <h2>{product.name}</h2>
        <div className="between">
          <span>On hand · {warehouse.code}</span>
          <strong>
            {qty === undefined ? '…' : Number(qty)} {product.unitAbbr}
          </strong>
        </div>
      </div>
      {can('inventory.adjust') && (
        <form
          className="panel"
          onSubmit={(e) => {
            e.preventDefault();
            void save(true);
          }}
        >
          <h3>Adjust stock</h3>
          <label>
            New count ({product.unitAbbr})
            <input
              required
              inputMode="decimal"
              pattern="[0-9]+([.][0-9]{1,4})?"
              placeholder="Actual quantity on hand"
              value={count}
              onChange={(e) => setCount(e.target.value)}
            />
          </label>
          <label>
            Reason
            <input
              required
              minLength={3}
              maxLength={300}
              placeholder="e.g. Shelf count"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <button
            className="primary"
            disabled={busy || qty === undefined || reason.trim().length < 3}
          >
            Update stock
          </button>
        </form>
      )}
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault();
          void save(false);
        }}
      >
        <h3>Prices · LKR</h3>
        <small>Applies to all branches</small>
        <div className="grid">
          {(Object.keys(prices) as (keyof typeof prices)[]).map(
            (key) =>
              values[key] !== undefined && (
                <label key={key}>
                  {prices[key]}
                  <input
                    disabled={!can('products.write')}
                    inputMode="decimal"
                    pattern="[0-9]+([.][0-9]{1,2})?"
                    required
                    value={values[key]}
                    onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                  />
                </label>
              ),
          )}
        </div>
        {can('products.write') && (
          <button disabled={busy} className="primary">
            Save prices
          </button>
        )}
      </form>
      {(notice || error) && (
        <div className={error ? 'error toast' : 'success toast'} role="status">
          {notice && <Check />}
          {notice || error}
        </div>
      )}
    </>
  );
}
