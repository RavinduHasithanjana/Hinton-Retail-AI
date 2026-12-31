import { useEffect, useState } from 'react';
import { Camera, Plus, Trash2, FileImage, Check, ArrowLeft } from 'lucide-react';
import {
  api,
  list,
  message,
  money,
  photo,
  type Product,
  type Receipt,
  type Supplier,
  type Warehouse,
  type Scan,
} from './api';
import { Finder } from './Stock';

type Line = { source: string; product?: Product; qty: string; unitCost: string };
const norm = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ');
function unique<T extends { name: string }>(rows: T[], name: string) {
  const matches = rows.filter((row) => norm(row.name) === norm(name));
  return matches.length === 1 ? matches[0] : undefined;
}
const valid = (s: string) => /^\d{1,10}(\.\d{1,4})?$/.test(s) && Number(s) > 0;
// Match the API's 4-decimal line rounding followed by 2-decimal currency rounding.
function scaled(value: string) {
  const [whole, decimal = ''] = value.split('.');
  return BigInt(whole + decimal.padEnd(4, '0'));
}
function amount(line: Line) {
  if (!valid(line.qty) || !valid(line.unitCost)) return NaN;
  const line4 = (scaled(line.qty) * scaled(line.unitCost) + 5000n) / 10000n;
  return Number((line4 + 50n) / 100n) / 100;
}

export function Receive({
  warehouse,
  done,
  dirty,
  posting,
}: {
  warehouse: Warehouse;
  posting: (state: boolean) => void;
  done: (receipt: Receipt) => void;
  dirty: (state: boolean) => void;
}) {
  const [suppliers, setSuppliers] = useState<Supplier[]>([]),
    [supplier, setSupplier] = useState(''),
    [reference, setReference] = useState('');
  const [lines, setLines] = useState<Line[]>([]),
    [picker, setPicker] = useState<number>(),
    [review, setReview] = useState(false);
  const [image, setImage] = useState<Blob>(),
    [preview, setPreview] = useState(''),
    [scan, setScan] = useState<Scan>();
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    list<Supplier>('/suppliers?pageSize=100')
      .then(setSuppliers)
      .catch((e) => setError(message(e)));
  }, []);
  useEffect(() => {
    dirty(Boolean(lines.length || supplier || reference || image));
  }, [lines, supplier, reference, image, dirty]);
  useEffect(() => {
    if (!image) return;
    const url = URL.createObjectURL(image);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [image]);
  function change(i: number, partial: Partial<Line>) {
    setLines((prev) => prev.map((row, index) => (index === i ? { ...row, ...partial } : row)));
  }
  async function choose(file: File) {
    setBusy(true);
    setError('');
    try {
      setImage(await photo(file));
      setScan(undefined);
    } catch {
      setError('Could not open this image. Try a JPEG photo.');
    } finally {
      setBusy(false);
    }
  }
  async function extract() {
    if (!image) return;
    if (
      (lines.length || reference || supplier) &&
      !confirm('Replace the current draft with the scanned items?')
    )
      return;
    setBusy(true);
    setError('');
    try {
      const result = await api<Scan>('/purchases/scan-invoice', image);
      const catalog = await list<Product>('/products?activeOnly=true&pageSize=500');
      setSupplier(unique(suppliers, result.supplier)?.id ?? '');
      setReference(result.reference);
      setScan(result);
      setLines(
        result.items.map((item) => ({
          source: item.name,
          qty: item.qty,
          unitCost: item.unitCost,
          product: unique(catalog, item.name),
        })),
      );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function check() {
    setError('');
    if (!supplier || !reference.trim() || reference.trim().length > 80)
      return setError('Choose a supplier and enter a reference up to 80 characters.');
    if (
      !lines.length ||
      lines.length > 200 ||
      lines.some((l) => !l.product || !valid(l.qty) || !valid(l.unitCost))
    )
      return setError(
        'Match each product and enter a positive quantity and unit cost for 1–200 items.',
      );
    if (new Set(lines.map((l) => l.product!.id)).size !== lines.length)
      return setError('Combine repeated products before confirming.');
    setReview(true);
    window.scrollTo(0, 0);
  }
  async function post() {
    if (busy) return;
    posting(true);
    setBusy(true);
    setError('');
    try {
      const result = await api<Receipt>('/purchases/grns', {
        branchId: warehouse.branchId,
        supplierId: supplier,
        supplierReference: reference.trim(),
        items: lines.map((l) => ({ productId: l.product!.id, qty: l.qty, unitCost: l.unitCost })),
      });
      dirty(false);
      done(result);
    } catch (e) {
      setError(message(e) + ' Check GRN history before retrying if the connection dropped.');
    } finally {
      posting(false);
      setBusy(false);
    }
  }
  if (picker !== undefined)
    return (
      <>
        <button onClick={() => setPicker(undefined)}>
          <ArrowLeft /> Back to receipt
        </button>
        <Finder
          initial={lines[picker]?.source ?? ''}
          choose={(product) => {
            if (picker === lines.length)
              setLines([
                ...lines,
                {
                  product,
                  source: '',
                  qty: '1',
                  unitCost: Number(product.purchasePrice) > 0 ? product.purchasePrice! : '',
                },
              ]);
            else change(picker, { product });
            setPicker(undefined);
          }}
        />
      </>
    );
  const total = lines.reduce((sum, row) => sum + amount(row), 0);
  return (
    <>
      {review ? (
        <>
          <h2>Review receipt</h2>
          <div className="panel">
            <strong>{suppliers.find((s) => s.id === supplier)?.name}</strong>
            <span>Invoice {reference}</span>
            <small>
              {warehouse.branchName} · {warehouse.name}
            </small>
          </div>
        </>
      ) : (
        <div className="panel">
          <h3>Supplier invoice</h3>
          <div className="row">
            <label className="action">
              <Camera /> Camera
              <input
                className="file"
                type="file"
                aria-label="Take photo"
                capture="environment"
                accept="image/*"
                disabled={busy}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void choose(f);
                  e.target.value = '';
                }}
              />
            </label>
            <label className="action">
              <FileImage /> Upload
              <input
                className="file"
                type="file"
                aria-label="Upload invoice"
                accept="image/*"
                disabled={busy}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void choose(f);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          {preview ? (
            <>
              <details>
                <summary>View photo</summary>
                <img src={preview} alt="Supplier invoice" />
              </details>
              <small>
                Reading sends this photo to the configured AI provider. Check every item before
                confirming.
              </small>
              <button disabled={busy || !suppliers.length} onClick={extract}>
                {busy ? 'Processing…' : 'Read invoice with AI'}
              </button>
            </>
          ) : (
            <small>Photograph one invoice or enter the details below.</small>
          )}
          {scan && (
            <p className="hint">
              Detected supplier · {scan.supplier || 'Unknown'}
              <br />
              Check quantities, costs and units. Select a product for every unmatched line.
            </p>
          )}
          <label>
            Supplier
            <select
              aria-label="Supplier"
              disabled={busy}
              value={supplier}
              onChange={(e) => setSupplier(e.target.value)}
            >
              <option value="">Select supplier</option>
              {suppliers.map((s) => (
                <option value={s.id} key={s.id}>
                  {s.name} · {s.code}
                </option>
              ))}
            </select>
          </label>
          <label>
            Invoice or delivery reference
            <input
              disabled={busy}
              placeholder="Supplier invoice number"
              maxLength={80}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
            />
          </label>
        </div>
      )}
      <div className="between">
        <h3>Items ({lines.length})</h3>
        <small>LKR</small>
      </div>
      {lines.map((l, i) => (
        <div key={i} className="panel">
          {l.source && <small>On invoice · {l.source}</small>}
          {review ? (
            <>
              <strong>
                {l.product!.name} · {l.product!.sku}
              </strong>
              <div className="between">
                <span>
                  {l.qty} {l.product!.unitAbbr} × {l.unitCost}
                </span>
                <b>{money(amount(l))}</b>
              </div>
            </>
          ) : (
            <>
              <div className="row">
                <button className="choose" disabled={busy} onClick={() => setPicker(i)}>
                  {l.product ? l.product.name + ' · ' + l.product.sku : 'Match product'}
                </button>
                <button
                  className="square remove"
                  disabled={busy}
                  aria-label="Remove line"
                  onClick={() => setLines(lines.filter((_, n) => n !== i))}
                >
                  <Trash2 />
                </button>
              </div>
              <div className="grid">
                <label>
                  Qty {l.product?.unitAbbr}
                  <input
                    disabled={busy}
                    inputMode="decimal"
                    value={l.qty}
                    onChange={(e) => change(i, { qty: e.target.value })}
                  />
                </label>
                <label>
                  Unit cost
                  <input
                    disabled={busy}
                    inputMode="decimal"
                    value={l.unitCost}
                    onChange={(e) => change(i, { unitCost: e.target.value })}
                  />
                </label>
              </div>
            </>
          )}
        </div>
      ))}
      {!review && (
        <button disabled={busy} onClick={() => setPicker(lines.length)}>
          <Plus />
          Add product
        </button>
      )}
      {lines.length > 0 && Number.isFinite(total) && (
        <div className="panel">
          <div className="between">
            <b>Items total</b>
            <strong>LKR {money(total)}</strong>
          </div>
          {scan?.total && (
            <small>
              Scanned total · {scan.total}
              {Math.abs(Number(scan.total) - total) >= 0.005 ? ' · Check difference' : ''}
            </small>
          )}
        </div>
      )}
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
      {review ? (
        <>
          <small>
            Confirmation posts this GRN and adds the quantities to stock. Supplier billing is
            separate.
          </small>
          <button className="primary" disabled={busy} onClick={post}>
            <Check />
            {busy ? 'Posting…' : 'Confirm GRN & update stock'}
          </button>
          <button disabled={busy} onClick={() => setReview(false)}>
            Edit receipt
          </button>
        </>
      ) : (
        <button disabled={busy || !lines.length} className="primary" onClick={check}>
          Review GRN
        </button>
      )}
    </>
  );
}
