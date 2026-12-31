import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowRight,
  Boxes,
  Camera,
  ChevronRight,
  History,
  House,
  LogOut,
  MapPin,
  PackageCheck,
  PackagePlus,
  ScanBarcode,
} from 'lucide-react';
import {
  api,
  login,
  clearSession,
  message,
  money,
  type Product,
  type Warehouse,
  type Receipt,
  type Me,
} from './api';
import { Finder, ProductView } from './Stock';
import { Receive } from './Receive';
import './style.css';

const date = (s: string) =>
  new Date(s).toLocaleString('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Colombo',
  });
function HistoryList({
  warehouse,
  open,
  recent = false,
}: {
  warehouse: Warehouse;
  open: (id: string) => void;
  recent?: boolean;
}) {
  const [rows, setRows] = useState<Receipt[]>([]),
    [status, setStatus] = useState('Loading…'),
    [query, setQuery] = useState(''),
    [page, setPage] = useState(1);
  const size = recent ? 3 : 20;
  useEffect(() => {
    let active = true;
    setStatus('Loading…');
    const timer = setTimeout(
      () =>
        api<Receipt[]>(
          '/purchases/grns?branchId=' +
            warehouse.branchId +
            '&pageSize=' +
            size +
            '&page=' +
            page +
            '&search=' +
            encodeURIComponent(query.trim()),
        )
          .then((data) => {
            if (active) {
              setRows(data);
              setStatus(data.length ? '' : 'No receipts found for this branch.');
            }
          })
          .catch((e) => {
            if (active) setStatus(message(e));
          }),
      query ? 250 : 0,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, page, warehouse, size]);
  return (
    <>
      {!recent && (
        <input
          type="search"
          placeholder="GRN, invoice or supplier"
          aria-label="Search receipts"
          value={query}
          onChange={(e) => {
            setPage(1);
            setQuery(e.target.value);
          }}
        />
      )}
      {status ? (
        <p className="sub">{status}</p>
      ) : (
        <div className="list">
          {rows.map((row) => (
            <button className="entry" key={row.id} onClick={() => open(row.id)}>
              <span>
                {row.supplierName}
                <small>
                  {row.grnNo} · {date(row.receivedAt)}
                </small>
              </span>
              <b>{money(row.itemsTotal)}</b>
              <ChevronRight />
            </button>
          ))}
        </div>
      )}
      <div className="row">
        {page > 1 && <button onClick={() => setPage(page - 1)}>Previous</button>}
        {!recent && !status && rows.length === size && (
          <button onClick={() => setPage(page + 1)}>Next</button>
        )}
      </div>
    </>
  );
}
function ReceiptView({ id }: { id: string }) {
  const [item, setItem] = useState<Receipt>(),
    [error, setError] = useState('');
  useEffect(() => {
    api<Receipt>('/purchases/grns/' + id)
      .then(setItem)
      .catch((e) => setError(message(e)));
  }, [id]);
  if (!item) return <p>{error || 'Loading receipt…'}</p>;
  return (
    <>
      <div className="panel">
        <small>
          {item.grnNo} · {date(item.receivedAt)}
        </small>
        <h2>{item.supplierName}</h2>
        <span>{item.notes}</span>
      </div>
      <div className="panel">
        {item.items?.map((l, i) => (
          <div key={i} className="between line">
            <span>
              {l.productName}
              <small>
                {Number(l.qty)} × {Number(l.unitCost)}
              </small>
            </span>
            <b>{money(l.lineTotal)}</b>
          </div>
        ))}
        <div className="between">
          <b>Total · LKR</b>
          <strong>{money(item.items?.reduce((s, i) => s + Number(i.lineTotal), 0) ?? 0)}</strong>
        </div>
      </div>
    </>
  );
}
type Session = { me: Me; warehouses: Warehouse[] };
function SignIn({ enter }: { enter: (session: Session) => void }) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  return (
    <div className="login">
      <div>
        <img src="/icon.svg" alt="" />
        <h1>
          Hinton <span>Inventory</span>
        </h1>
        <p>W L Perera Hardware Stores</p>
      </div>
      <form
        className="panel"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const me = await login(Object.fromEntries(new FormData(e.currentTarget)));
            if (!me.permissions.includes('inventory.read'))
              throw Error('Inventory access is required. Contact your manager.');
            const warehouses = (await api<Warehouse[]>('/inventory/warehouses')).filter((w) =>
              me.user.roles.some((r) => !r.branchId || r.branchId === w.branchId),
            );
            if (!warehouses.length) throw Error('No active warehouse available for this account.');
            enter({ me, warehouses });
          } catch (e) {
            clearSession();
            setError(message(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        <h2>Sign in</h2>
        <label>
          Organization
          <input name="organizationSlug" autoCapitalize="none" defaultValue="wl-perera" required />
        </label>
        <label>
          Email
          <input
            name="email"
            type="email"
            autoComplete="username"
            placeholder="staff@example.com"
            required
          />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
        {error && (
          <div role="alert" className="error">
            {error}
          </div>
        )}
        <button className="primary" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
          <ArrowRight />
        </button>
      </form>
    </div>
  );
}
type Tab = 'Home' | 'Stock' | 'Receive' | 'History';
function Inventory({
  session: { me, warehouses },
  logout,
}: {
  session: Session;
  logout: () => void;
}) {
  const [posting, setPosting] = useState(false);
  const [warehouse, setWarehouse] = useState(
      warehouses.find((w) => w.code === 'PDR-WH') ?? warehouses[0],
    ),
    [tab, setTab] = useState<Tab>('Home'),
    [product, setProduct] = useState<Product>(),
    [receipt, setReceipt] = useState(''),
    [success, setSuccess] = useState(''),
    [dirty, setDirty] = useState(false);
  const can = (key: string) => me.permissions.includes(key);
  const receive = can('purchases.write') && can('products.read') && can('suppliers.read');
  const locations = warehouses.filter(
    (w, i) => warehouses.findIndex((v) => v.branchId === w.branchId) === i,
  );
  useEffect(() => {
    if (!dirty) return;
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const leave = () => !posting && (!dirty || confirm('Discard this unposted receipt?'));
  function go(next: Tab) {
    if (next === tab && dirty) return;
    if (!leave()) return;
    setDirty(false);
    setProduct(undefined);
    setReceipt('');
    setSuccess('');
    setTab(next);
    window.scrollTo(0, 0);
  }
  function open(id: string) {
    go('History');
    setReceipt(id);
  }
  return (
    <div className="shell">
      <header>
        <div className="between">
          <div className="brand">
            <img src="/icon.svg" alt="" />
            Hinton <span>Inventory</span>
          </div>
          <button
            className="icon"
            disabled={posting}
            aria-label="Sign out"
            onClick={() => {
              if (leave()) logout();
            }}
          >
            <LogOut />
          </button>
        </div>
        <div className="location">
          <MapPin size={17} />
          <select
            aria-label="Branch"
            disabled={tab === 'Receive' || !!receipt || !!product}
            value={warehouse.id}
            onChange={(e) => setWarehouse(locations.find((w) => w.id === e.target.value)!)}
          >
            {locations.map((w) => (
              <option key={w.id} value={w.id}>
                {w.branchName} · {w.code}
              </option>
            ))}
          </select>
        </div>
      </header>
      <main key={warehouse.id}>
        {success && (
          <div role="status" className="success">
            <PackageCheck />
            {success}
          </div>
        )}
        {tab === 'Home' && (
          <>
            <div>
              <small className="overline">{me.organization.name}</small>
              <h1>Inventory</h1>
            </div>
            {receive && (
              <button className="hero" onClick={() => go('Receive')}>
                <span>
                  <Camera size={27} />
                  <strong>Receive goods</strong>
                  <span>Scan an invoice or enter items</span>
                </span>
                <ArrowRight />
              </button>
            )}
            <div className="grid">
              {can('products.read') && (
                <button className="tile" onClick={() => go('Stock')}>
                  <ScanBarcode />
                  Check stock<small>Search or scan</small>
                </button>
              )}
              {can('purchases.read') && (
                <button className="tile" onClick={() => go('History')}>
                  <History />
                  GRN history<small>View receipts</small>
                </button>
              )}
            </div>
            {can('purchases.read') && (
              <>
                <h3>Recent receipts</h3>
                <HistoryList recent warehouse={warehouse} open={open} />
              </>
            )}
          </>
        )}
        {tab === 'Stock' &&
          (product ? (
            <>
              <button className="link" onClick={() => setProduct(undefined)}>
                ← All products
              </button>
              <ProductView product={product} warehouse={warehouse} can={can} />
            </>
          ) : (
            <>
              <h1>Stock & prices</h1>
              <Finder
                choose={(p) => {
                  setProduct(p);
                  window.scrollTo(0, 0);
                }}
              />
            </>
          ))}
        {tab === 'Receive' && (
          <>
            <h1>Receive goods</h1>
            <Receive
              posting={setPosting}
              warehouse={warehouse}
              dirty={setDirty}
              done={(r) => {
                setSuccess(r.grnNo + ' posted. Stock updated.');
                setTab(can('purchases.read') ? 'History' : 'Home');
                setReceipt(can('purchases.read') ? r.id : '');
                window.scrollTo(0, 0);
              }}
            />
          </>
        )}
        {tab === 'History' &&
          (receipt ? (
            <>
              <button className="link" onClick={() => go('History')}>
                ← GRN history
              </button>
              <ReceiptView id={receipt} />
            </>
          ) : (
            <>
              <h1>GRN history</h1>
              <HistoryList warehouse={warehouse} open={open} />
            </>
          ))}
      </main>
      <nav>
        {(
          [
            ['Home', House, true],
            ['Stock', Boxes, can('products.read')],
            ['Receive', PackagePlus, receive],
            ['History', History, can('purchases.read')],
          ] as const
        ).map(
          ([name, Icon, show]) =>
            show && (
              <button
                key={name}
                disabled={posting}
                aria-current={tab === name ? 'page' : undefined}
                onClick={() => go(name)}
              >
                <Icon />
                {name}
              </button>
            ),
        )}
      </nav>
    </div>
  );
}
function App() {
  const [session, setSession] = useState<Session>();
  useEffect(() => {
    const end = () => setSession(undefined);
    window.addEventListener('session-ended', end);
    return () => window.removeEventListener('session-ended', end);
  }, []);
  return session ? (
    <Inventory
      session={session}
      logout={() => {
        void api('/auth/logout', {}, 'POST').catch(() => {});
        clearSession();
        setSession(undefined);
      }}
    />
  ) : (
    <SignIn enter={setSession} />
  );
}
createRoot(document.getElementById('root')!).render(<App />);
if (import.meta.env.PROD && 'serviceWorker' in navigator)
  void navigator.serviceWorker.register('/sw.js');
