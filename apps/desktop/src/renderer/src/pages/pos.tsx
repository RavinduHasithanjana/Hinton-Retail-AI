import { loadActiveProducts } from '@/api/product-catalog';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clock, Loader2, Minus, PauseCircle, Plus, Printer, ScanLine, Search, ShoppingCart, Trash2, WifiOff, X } from 'lucide-react';
import { addMoney, applyPercent, formatMoney, multiplyQtyPrice, subtractMoney } from '@hinton/shared-utils';
import { posApi, type CartLine, type PaymentLine, type PosCustomer, type PosProduct, type SaleResult } from '@/api/pos-api';
import { api } from '@/api/client';
import { useAuthStore } from '@/stores/auth-store';
import { useSyncStore } from '@/stores/sync-store';
import { offlineStore, type LoadedOfflineSnapshot } from '@/services/offline-store';
import { Badge, Button, Card, Input, Label } from '@/components/ui';
import { cn } from '@/utils/cn';
import { productSuggestions } from '@/utils/product-search';
import { printInvoice } from '@/utils/print-receipt';

interface HeldBillRow {
  id: string;
  label: string;
  customerId: string | null;
  customerName: string | null;
  customerCode: string | null;
  customerPriceKind: string | null;
  invoiceDiscount: string;
  items: Array<{
    productId: string;
    sku: string;
    name: string;
    unitAbbr: string;
    retailPrice: string;
    wholesalePrice: string;
    contractorPrice: string;
    minSellPrice: string;
    taxRate: string;
    qty: string;
    discountPct: number;
  }>;
  createdAt: string;
}

interface ShiftInfo {
  id: string;
  branchId: string;
  branchName: string;
  openedAt: string;
  openingFloat: string;
  cashSalesTotal: string;
  cashRefundsTotal: string;
  expectedCash: string;
}

/**
 * POS billing — the counter workhorse (spec §7).
 *
 * Keyboard flow: scan/type in the search box → Enter adds (exact barcode/SKU
 * match) or shows matches; F2 = pay; Esc = clear. Prices come from the
 * server per customer tier — the UI never invents them.
 */
export function PosPage(): React.JSX.Element {
  const { me, hasPermission } = useAuthStore();
  const canApproveDiscount = hasPermission('sales.discount.approve');

  const [branchId, setBranchId] = useState<string>('');
  const [searchText, setSearchText] = useState('');
  const [matches, setMatches] = useState<PosProduct[]>([]);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [customer, setCustomer] = useState<PosCustomer | null>(null);
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerMatches, setCustomerMatches] = useState<PosCustomer[]>([]);
  const [invoiceDiscount, setInvoiceDiscount] = useState('0');
  const [payments, setPayments] = useState<PaymentLine[]>([{ method: 'cash', amount: '0' }]);
  const [managerPin, setManagerPin] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [floorPrompt, setFloorPrompt] = useState(false);
  const [lastSale, setLastSale] = useState<SaleResult | null>(null);
  const [matchIndex, setMatchIndex] = useState(-1);
  const [showHeldDrawer, setShowHeldDrawer] = useState(false);
  const [showShiftModal, setShowShiftModal] = useState(false);
  const [shiftAmount, setShiftAmount] = useState('0.00');
  const [shiftNotes, setShiftNotes] = useState('');
  const [localSnapshot, setLocalSnapshot] = useState<LoadedOfflineSnapshot | null>(null);
  const queryClient = useQueryClient();
  const { isOnline, simulatedOffline, pendingCount, pullSnapshot, queueOfflineSale } = useSyncStore();
  const offlineMode = !isOnline || simulatedOffline;

  // Load local SQLite snapshot immediately on mount for instant offline fallback.
  useEffect(() => {
    void offlineStore.getSnapshot().then((snap) => {
      setLocalSnapshot(snap);
      if (snap.branch?.id) {
        setBranchId((cur) => cur || snap.branch!.id);
      }
    });
  }, []);

  // Refresh the local SQLite snapshot silently whenever online and branch is known.
  useEffect(() => {
    if (!offlineMode && branchId) {
      void pullSnapshot(branchId).then((ok) => {
        if (ok) void offlineStore.getSnapshot().then(setLocalSnapshot);
      });
    }
  }, [offlineMode, branchId, pullSnapshot]);

  const shiftQ = useQuery({
    queryKey: ['pos-shift-current'],
    queryFn: () => api<ShiftInfo | null>('/pos-ops/shifts/current'),
  });
  const currentShift = shiftQ.data?.data ?? null;

  const heldQ = useQuery({
    queryKey: ['pos-held', branchId],
    queryFn: () => api<HeldBillRow[]>(`/pos-ops/held${branchId ? `?branchId=${branchId}` : ''}`),
    enabled: Boolean(branchId),
  });
  const heldBills = heldQ.data?.data ?? [];

  const holdMut = useMutation({
    mutationFn: (label: string) =>
      api('/pos-ops/held', {
        method: 'POST',
        body: {
          branchId,
          label,
          customerId: customer?.id ?? null,
          invoiceDiscount: invoiceDiscount || '0.00',
          items: cart.map((l) => ({
            productId: l.product.id,
            sku: l.product.sku,
            name: l.product.name,
            unitAbbr: l.product.unitAbbr,
            retailPrice: l.product.retailPrice,
            wholesalePrice: l.product.wholesalePrice,
            contractorPrice: l.product.contractorPrice,
            minSellPrice: l.product.minSellPrice,
            taxRate: String(l.product.taxRate ?? '0'),
            qty: l.qty,
            discountPct: l.discountPct,
          })),
        },
      }),
    onSuccess: () => {
      setCart([]);
      setCustomer(null);
      setInvoiceDiscount('0');
      setPayments([{ method: 'cash', amount: '0' }]);
      void queryClient.invalidateQueries({ queryKey: ['pos-held'] });
    },
  });

  const deleteHeldMut = useMutation({
    mutationFn: (id: string) => api(`/pos-ops/held/${id}`, { method: 'DELETE' }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['pos-held'] }),
  });

  const openShiftMut = useMutation({
    mutationFn: () =>
      api('/pos-ops/shifts/open', {
        method: 'POST',
        body: { branchId, openingFloat: shiftAmount || '0.00', notes: shiftNotes || undefined },
      }),
    onSuccess: () => {
      setShowShiftModal(false);
      setShiftAmount('0.00');
      setShiftNotes('');
      void queryClient.invalidateQueries({ queryKey: ['pos-shift-current'] });
    },
  });

  const closeShiftMut = useMutation({
    mutationFn: (shiftId: string) =>
      api(`/pos-ops/shifts/${shiftId}/close`, {
        method: 'POST',
        body: { countedCash: shiftAmount || '0.00', notes: shiftNotes || undefined },
      }),
    onSuccess: () => {
      setShowShiftModal(false);
      setShiftAmount('0.00');
      setShiftNotes('');
      void queryClient.invalidateQueries({ queryKey: ['pos-shift-current'] });
    },
  });

  const resumeHeldBill = (held: HeldBillRow) => {
    setCart(
      held.items.map((i) => ({
        product: {
          id: i.productId,
          sku: i.sku,
          barcode: null,
          name: i.name,
          unitAbbr: i.unitAbbr,
          retailPrice: i.retailPrice,
          wholesalePrice: i.wholesalePrice,
          contractorPrice: i.contractorPrice,
          minSellPrice: i.minSellPrice,
          taxRate: i.taxRate,
          qtyOnHand: null,
          qtyReserved: null,
          isActive: true,
        },
        qty: i.qty,
        discountPct: i.discountPct,
      })),
    );
    if (held.customerId && held.customerName) {
      setCustomer({
        id: held.customerId,
        code: held.customerCode ?? '',
        name: held.customerName,
        phone: null,
        customerType: 'retail',
        priceKind: (held.customerPriceKind as PosCustomer['priceKind']) ?? 'retail',
      });
    } else {
      setCustomer(null);
    }
    setInvoiceDiscount(held.invoiceDiscount || '0');
    setShowHeldDrawer(false);
    deleteHeldMut.mutate(held.id);
  };

  const searchRef = useRef<HTMLInputElement>(null);
  const qtyInputRef = useRef<HTMLInputElement>(null);
  const [pendingQty, setPendingQty] = useState('1');

  const { data: branches } = useQuery({
    queryKey: ['branches'],
    queryFn: () => posApi.listBranches(),
    enabled: hasPermission('branches.read'),
  });

  useEffect(() => {
    // Prefer the session's bound branch (PIN logins are branch-bound);
    // otherwise default to PDR/main branch once the list loads.
    if (me?.branch?.id) {
      setBranchId((current) => current || me.branch!.id);
    } else if (!branchId && branches && branches.length > 0) {
      const pdr = branches.find((b) => b.code === 'PDR') ?? branches[0];
      if (pdr) setBranchId(pdr.id);
    }
  }, [branches, branchId, me]);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  // Full catalog (small for a hardware store) fetched ONCE and cached for
  // 5 minutes — dropdown filtering happens client-side, so typing is
  // instant even over a slow WAN link.
  const {
    data: catalog,
    error: catalogError,
    isLoading: catalogLoading,
  } = useQuery({
    queryKey: ['pos-catalog', 'all'],
    queryFn: loadActiveProducts<PosProduct>,
    enabled: !offlineMode,
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
  });

  // Seamless fallback to local SQLite snapshot when offline or before API responds.
  const catalogList = useMemo<PosProduct[]>(() => {
    if (!offlineMode && catalog?.data && catalog.data.length > 0) return catalog.data;
    return (localSnapshot?.products ?? []).map((p) => ({
      ...p,
      isActive: true,
    }));
  }, [offlineMode, catalog, localSnapshot]);

  const priceKind = customer?.priceKind ?? 'retail';
  const priceOf = useCallback(
    (p: PosProduct) =>
      priceKind === 'contractor'
        ? p.contractorPrice
        : priceKind === 'wholesale'
          ? p.wholesalePrice
          : p.retailPrice,
    [priceKind],
  );

  // ---- totals (decimal-safe, display-only until the server confirms) ----
  const totals = useMemo(() => {
    let subtotal = '0.00';
    let itemDiscounts = '0.00';
    for (const line of cart) {
      const gross = multiplyQtyPrice(line.qty, priceOf(line.product));
      const disc = applyPercent(gross, String(line.discountPct));
      subtotal = addMoney(subtotal, gross);
      itemDiscounts = addMoney(itemDiscounts, disc);
    }
    const net = subtractMoney(subtotal, itemDiscounts);
    const total = subtractMoney(net, invoiceDiscount || '0');
    return { subtotal, itemDiscounts, net, total: Number(total) < 0 ? '0.00' : total };
  }, [cart, invoiceDiscount, priceOf]);

  const paid = useMemo(
    () => payments.reduce((acc, p) => addMoney(acc, p.amount || '0'), '0.00'),
    [payments],
  );
  const due = subtractMoney(totals.total, paid);

  // ---- add / remove lines ----
  const addProduct = useCallback((p: PosProduct, qty = '1') => {
    setCart((prev) => {
      const existing = prev.find((l) => l.product.id === p.id);
      if (existing) {
        return prev.map((l) =>
          l.product.id === p.id ? { ...l, qty: String(Number(l.qty) + Number(qty)) } : l,
        );
      }
      return [...prev, { product: p, qty, discountPct: 0 }];
    });
  }, []);

  const updateLine = (productId: string, patch: Partial<CartLine>) => {
    setCart((prev) => prev.map((l) => (l.product.id === productId ? { ...l, ...patch } : l)));
  };

  const removeLine = (productId: string) => {
    setCart((prev) => prev.filter((l) => l.product.id !== productId));
  };

  // ---- search/scan handling ----
  const runSearch = async () => {
    const text = searchText.trim();
    if (!text) {
      setMatches([]);
      return;
    }
    setError(null);

    // Text input: prefer the cached catalog (instant, no round trip).
    if (!/^\d+$/.test(text)) {
      const filtered = productSuggestions(catalogList, text);
      if (filtered.length === 0 && !offlineMode) {
        try {
          const results = await posApi.searchProducts(text);
          if (searchRef.current?.value.trim() !== text) return;
          if (results.length > 0) {
            setMatches(results);
            setMatchIndex(0);
            return;
          }
        } catch {
          setError('Product search failed. Check the connection and try again.');
          return;
        }
      }
      if (filtered.length === 1) {
        addProduct(filtered[0] as PosProduct, pendingQty);
        setSearchText('');
        setMatches([]);
        setPendingQty('1');
        searchRef.current?.focus();
        return;
      }
      if (filtered.length > 1) {
        setMatches(filtered);
        setMatchIndex(0);
        return; // let the cashier pick with arrows/Enter
      }
    }

    // Digits (barcode) or no local match: check local SQLite snapshot first when offline,
    // otherwise fall back to exact server lookup.
    const exactLocal = catalogList.find(
      (p) => (p.barcode && p.barcode === text) || p.sku.toLowerCase() === text.toLowerCase(),
    );
    if (exactLocal) {
      addProduct(exactLocal, pendingQty !== '1' ? pendingQty : '1');
      setSearchText('');
      setMatches([]);
      setPendingQty('1');
      searchRef.current?.focus();
      return;
    }
    if (offlineMode) {
      setError('No product matches this code in local offline cache');
      return;
    }
    try {
      const exact = await posApi.lookupProduct(text, branchId || undefined);
      addProduct(exact, pendingQty !== '1' ? pendingQty : '1');
      setSearchText('');
      setMatches([]);
      setPendingQty('1');
      searchRef.current?.focus();
    } catch {
      setError('No product matches this code');
    }
  };

  // Live filtering: instant, client-side against the cached catalog —
  // pressing letters narrows the list with ZERO server round trips. Pure
  // digits are treated as a barcode mid-scan (wait for Enter/scan trigger).
  useEffect(() => {
    const text = searchText.trim().toLowerCase();
    if (text.length === 0) {
      setMatches([]);
      setMatchIndex(-1);
      return;
    }
    if (/^\d{6,}$/.test(text)) {
      setMatches([]);
      setMatchIndex(-1);
      return;
    } // barcode mid-scan — wait for Enter

    const filtered = productSuggestions(catalogList, text);
    setMatches(filtered);
    setMatchIndex(filtered.length > 0 ? 0 : -1);
  }, [searchText, catalogList]);

  // Customers cached once and filtered client-side — same WAN-avoidance as
  // the product catalog.
  const { data: customersCache } = useQuery({
    queryKey: ['pos-customers'],
    queryFn: () => api<PosCustomer[]>('/customers?pageSize=500'),
    enabled: !offlineMode,
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
  });
  const customersList = useMemo<PosCustomer[]>(() => {
    const source =
      !offlineMode && customersCache?.data && customersCache.data.length > 0
        ? customersCache.data
        : (localSnapshot?.customers ?? []);
    return source.filter((c) => c.customerType !== 'walk_in');
  }, [offlineMode, customersCache, localSnapshot]);

  const searchCustomer = (text: string) => {
    setCustomerSearch(text);
    const q = text.trim().toLowerCase();
    if (q.length < 2) {
      setCustomerMatches([]);
      return;
    }
    setCustomerMatches(
      customersList
        .filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            c.code.toLowerCase().includes(q) ||
            (c.phone ?? '').includes(q),
        )
        .slice(0, 15),
    );
  };

  // ---- payment helpers ----
  const setPayment = (index: number, patch: Partial<PaymentLine>) => {
    setPayments((prev) => prev.map((p, i) => (i === index ? { ...p, ...patch } : p)));
  };

  const fillRemaining = (index: number) => {
    const others = payments
      .filter((_, i) => i !== index)
      .reduce((acc, p) => addMoney(acc, p.amount || '0'), '0.00');
    const remaining = subtractMoney(totals.total, others);
    setPayment(index, { amount: Number(remaining) < 0 ? '0.00' : remaining });
  };

  // ---- submit ----
  const submit = async (pin?: string) => {
    if (cart.length === 0) {
      setError('Cart is empty');
      return;
    }
    if (!branchId) {
      setError('Select a branch first');
      return;
    }
    const queueToOfflineSqlite = async () => {
      if (payments.some((p) => p.method !== 'cash')) {
        setError('Offline POS accepts Cash payments only (credit, card & cheque require a live server).');
        return;
      }
      const branchCode =
        branches?.find((b) => b.id === branchId)?.code ??
        localSnapshot?.branch?.code ??
        me?.branch?.code ??
        'POS';
      const entry = await queueOfflineSale({
        branchId,
        branchCode,
        customerId: customer?.id ?? null,
        customerName: customer?.name ?? 'Walk-in Customer',
        items: cart.map((l) => {
          const unitPrice = priceOf(l.product);
          const gross = multiplyQtyPrice(l.qty, unitPrice);
          const disc = applyPercent(gross, String(l.discountPct));
          return {
            productId: l.product.id,
            productName: l.product.name,
            sku: l.product.sku,
            unitAbbr: l.product.unitAbbr,
            qty: l.qty,
            discountPct: l.discountPct,
            expectedUnitPrice: unitPrice,
            lineTotal: subtractMoney(gross, disc),
          };
        }),
        subtotal: totals.subtotal,
        itemDiscountTotal: totals.itemDiscounts,
        invoiceDiscount: invoiceDiscount || '0.00',
        deliveryCharge: '0.00',
        taxTotal: '0.00',
        offlineTotal: totals.total,
        payments: payments.map((p) => ({
          method: 'cash' as const,
          amount: p.amount,
        })),
      });
      // Refresh local snapshot stock view after decrement.
      void offlineStore.getSnapshot().then(setLocalSnapshot);
      setLastSale({
        id: entry.idempotencyKey,
        invoiceNo: `${entry.localReceiptNo} (OFFLINE)`,
        total: totals.total,
        subtotal: totals.subtotal,
        itemDiscountTotal: totals.itemDiscounts,
        taxTotal: '0.00',
        paidAmount: totals.total,
        priceKind,
        customerName: customer?.name ?? 'Walk-in Customer',
        createdAt: entry.occurredAt,
        items: entry.payload.items.map((i) => ({
          productId: i.productId,
          productName: i.productName,
          sku: i.sku,
          qty: i.qty,
          unitPrice: i.expectedUnitPrice,
          discountPct: String(i.discountPct),
          lineTotal: i.lineTotal,
        })),
        payments: entry.payload.payments,
      });
      setCart([]);
      setCustomer(null);
      setCustomerSearch('');
      setInvoiceDiscount('0');
      setPayments([{ method: 'cash', amount: '0' }]);
      setManagerPin('');
      setFloorPrompt(false);
      setSearchText('');
      setMatches([]);
      searchRef.current?.focus();
    };

    setSubmitting(true);
    setError(null);
    try {
      if (offlineMode) {
        await queueToOfflineSqlite();
        return;
      }
      const { sale } = await posApi.createSale({
        branchId,
        customerId: customer?.id ?? null,
        items: cart.map((l) => ({
          productId: l.product.id,
          qty: l.qty,
          discountPct: l.discountPct,
        })),
        invoiceDiscount: invoiceDiscount || '0',
        deliveryCharge: '0',
        payments,
        ...(pin ? { managerPin: pin } : {}),
      });
      setLastSale(sale);
      void queryClient.invalidateQueries({ queryKey: ['pos-shift-current'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      // reset for the next customer
      setCart([]);
      setCustomer(null);
      setCustomerSearch('');
      setInvoiceDiscount('0');
      setPayments([{ method: 'cash', amount: '0' }]);
      setManagerPin('');
      setFloorPrompt(false);
      setSearchText('');
      setMatches([]);
      searchRef.current?.focus();
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string; details?: unknown };
      // Server dropped mid-sale: seamlessly fall back to SQLite offline cash queue!
      if (e.status === 0 || e.code === 'NETWORK') {
        useSyncStore.setState({ isOnline: false });
        await queueToOfflineSqlite();
        return;
      }
      if (e.code === 'DISCOUNT_BELOW_FLOOR' || e.code === 'MANAGER_APPROVAL_INVALID') {
        setFloorPrompt(true);
        setError(e.message ?? 'Manager approval required');
      } else if (e.code === 'INSUFFICIENT_STOCK') {
        setError(e.message ?? 'Insufficient stock');
      } else {
        setError(e.message ?? 'Sale failed');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const addFromMatches = (index: number) => {
    const p = matches[index];
    if (!p) return;
    addProduct(p, pendingQty);
    setMatches([]);
    setSearchText('');
    setMatchIndex(-1);
    setPendingQty('1');
    searchRef.current?.focus();
  };

  // Keyboard shortcuts: F2 pay, Esc clear, arrows navigate matches.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        if (!submitting && cart.length > 0) void submit(managerPin || undefined);
      }
      if (e.key === 'Escape') {
        setSearchText('');
        setMatches([]);
        setMatchIndex(-1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className="flex h-full gap-4">
      {/* LEFT: search + cart */}
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {offlineMode && (
          <div className="flex items-center justify-between gap-2 rounded-md border border-amber-400/50 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            <span className="flex items-center gap-2 font-medium">
              <WifiOff className="h-4 w-4 shrink-0" aria-hidden />
              Offline POS Mode — Cash sales queue into local SQLite ({catalogList.length} cached products) and sync automatically when online.
            </span>
            {pendingCount > 0 && <Badge className="border-amber-400 text-amber-700">{pendingCount} queued</Badge>}
          </div>
        )}
        <Card className="p-3">
          <div className="flex items-center gap-2">
            <ScanLine className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            <Input
              ref={searchRef}
              value={searchText}
              onChange={(e) => {
                setSearchText(e.target.value);
                setMatchIndex(-1);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  // Arrow-selected match wins; otherwise exact code lookup.
                  if (matchIndex >= 0 && matches[matchIndex]) {
                    addFromMatches(matchIndex);
                  } else {
                    void runSearch();
                  }
                }
                if (e.key === 'ArrowDown' && matches.length > 0) {
                  e.preventDefault();
                  setMatchIndex((i) => (i + 1) % matches.length);
                }
                if (e.key === 'ArrowUp' && matches.length > 0) {
                  e.preventDefault();
                  setMatchIndex((i) => (i <= 0 ? matches.length - 1 : i - 1));
                }
              }}
              placeholder="Scan barcode or type a name — list filters as you type (↑↓ + Enter)"
              className="font-medium"
              aria-label="Scan or search product"
            />
            <div className="flex items-center gap-1">
              <span className="text-xs text-muted">Qty</span>
              <Input
                ref={qtyInputRef}
                value={pendingQty}
                onChange={(e) => setPendingQty(e.target.value)}
                className="w-16 text-center"
                aria-label="Quantity for next scanned item"
              />
            </div>
            <Button variant="outline" size="sm" onClick={() => void runSearch()}>
              <Search className="h-4 w-4" aria-hidden />
            </Button>
          </div>
          {catalogError && (
            <p className="mt-1 text-xs text-red-500">
              Catalog failed to load — {(catalogError as Error).message}. Search falls back to the server.
            </p>
          )}
          {catalogLoading && (
            <p className="mt-1 text-xs text-muted">Loading product catalog…</p>
          )}
          {matches.length > 0 && (
            <div
              className="mt-2 max-h-56 overflow-y-auto rounded-md border border-border bg-card"
              role="listbox"
              aria-label="Product matches"
            >
              {matches.map((p, i) => (
                <button
                  key={p.id}
                  type="button"
                  role="option"
                  aria-selected={i === matchIndex}
                  className={cn(
                    'flex w-full items-center justify-between px-3 py-2 text-left text-sm',
                    i === matchIndex ? 'bg-primary/10' : 'hover:bg-background',
                  )}
                  onMouseEnter={() => setMatchIndex(i)}
                  onClick={() => addFromMatches(i)}
                >
                  <span className="truncate">
                    {p.name} <span className="text-muted">({p.sku})</span>
                  </span>
                  <span className="ml-2 shrink-0 font-medium">
                    {formatMoney(priceOf(p))} · {p.qtyOnHand ?? '—'} {p.unitAbbr}
                  </span>
                </button>
              ))}
              <div className="border-t border-border/60 px-3 py-1 text-[11px] text-muted">
                ↑↓ to select · Enter to add {pendingQty !== '1' ? `(${pendingQty} qty)` : ''} · Esc to close
              </div>
            </div>
          )}
        </Card>

        <Card className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
            <span className="flex items-center gap-2 text-sm font-semibold">
              <ShoppingCart className="h-4 w-4" aria-hidden />
              Bill ({cart.length} items)
            </span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={cart.length === 0 || holdMut.isPending}
                onClick={() => holdMut.mutate(customer ? customer.name : `Parked ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`)}
              >
                <PauseCircle className="h-3.5 w-3.5" /> Hold bill
              </Button>
              <Button size="sm" variant="outline" onClick={() => setShowHeldDrawer((v) => !v)}>
                Held ({heldBills.length})
              </Button>
              <Button
                size="sm"
                variant={currentShift ? 'outline' : 'default'}
                onClick={() => {
                  setShiftAmount(currentShift ? currentShift.expectedCash : '5000.00');
                  setShowShiftModal(true);
                }}
              >
                <Clock className="h-3.5 w-3.5" />
                {currentShift ? `Shift open (${formatMoney(currentShift.expectedCash)})` : 'Open shift'}
              </Button>
              <Badge>{priceKind}</Badge>
            </div>
          </div>
          {showHeldDrawer && (
            <div className="border-b border-border bg-background/50 px-4 py-2 text-xs">
              <div className="mb-1 flex items-center justify-between font-medium">
                <span>Held / Parked bills</span>
                <button type="button" onClick={() => setShowHeldDrawer(false)} className="text-muted hover:text-foreground">Close</button>
              </div>
              {heldBills.length === 0 ? (
                <p className="text-muted">No held bills.</p>
              ) : (
                <div className="flex flex-col gap-1">
                  {heldBills.map((h) => (
                    <div key={h.id} className="flex items-center justify-between rounded border border-border bg-card px-2 py-1">
                      <span>
                        <strong>{h.label}</strong> · {h.items.length} items
                      </span>
                      <div className="flex gap-1">
                        <Button size="sm" variant="outline" onClick={() => resumeHeldBill(h)}>Resume</Button>
                        <Button size="sm" variant="ghost" onClick={() => deleteHeldMut.mutate(h.id)} aria-label="Delete held bill">
                          <Trash2 className="h-3.5 w-3.5 text-red-500" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {cart.length === 0 ? (
              <p className="p-8 text-center text-sm text-muted">
                Scan a barcode or search to start a bill. F2 = pay, Esc = clear.
              </p>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted">
                    <th className="px-3 py-2 font-medium">Product</th>
                    <th className="px-2 py-2 font-medium">Price</th>
                    <th className="px-2 py-2 font-medium">Qty</th>
                    <th className="px-2 py-2 font-medium">Disc %</th>
                    <th className="px-3 py-2 text-right font-medium">Line</th>
                    <th className="px-2 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {cart.map((line) => {
                    const gross = multiplyQtyPrice(line.qty, priceOf(line.product));
                    const net = subtractMoney(gross, applyPercent(gross, String(line.discountPct)));
                    return (
                      <tr key={line.product.id} className="border-b border-border/60">
                        <td className="px-3 py-1.5">
                          <div className="font-medium">{line.product.name}</div>
                          <div className="text-xs text-muted">{line.product.sku}</div>
                        </td>
                        <td className="px-2 py-1.5 whitespace-nowrap">{priceOf(line.product)}</td>
                        <td className="px-2 py-1.5">
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              aria-label={`Decrease ${line.product.name}`}
                              className="rounded p-0.5 hover:bg-background"
                              onClick={() =>
                                updateLine(line.product.id, {
                                  qty: String(Math.max(1, Number(line.qty) - 1)),
                                })
                              }
                            >
                              <Minus className="h-3 w-3" aria-hidden />
                            </button>
                            <input
                              value={line.qty}
                              onChange={(e) =>
                                updateLine(line.product.id, {
                                  qty: e.target.value.replace(/[^\d.]/g, ''),
                                })
                              }
                              className="w-14 rounded border border-border bg-card px-1 py-0.5 text-center"
                              aria-label={`Quantity of ${line.product.name}`}
                            />
                            <button
                              type="button"
                              aria-label={`Increase ${line.product.name}`}
                              className="rounded p-0.5 hover:bg-background"
                              onClick={() =>
                                updateLine(line.product.id, { qty: String(Number(line.qty) + 1) })
                              }
                            >
                              <Plus className="h-3 w-3" aria-hidden />
                            </button>
                            <span className="text-xs text-muted">{line.product.unitAbbr}</span>
                          </div>
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            value={line.discountPct}
                            onChange={(e) =>
                              updateLine(line.product.id, {
                                discountPct: Number(e.target.value.replace(/[^\d.]/g, '')) || 0,
                              })
                            }
                            className="w-14 rounded border border-border bg-card px-1 py-0.5 text-center"
                            aria-label={`Discount percent for ${line.product.name}`}
                          />
                        </td>
                        <td className="px-3 py-1.5 text-right font-medium">{net}</td>
                        <td className="px-2 py-1.5">
                          <button
                            type="button"
                            aria-label={`Remove ${line.product.name}`}
                            className="rounded p-1 text-muted hover:bg-background hover:text-red-500"
                            onClick={() => removeLine(line.product.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </Card>
      </div>

      {/* RIGHT: customer + totals + payments */}
      <div className="flex w-96 shrink-0 flex-col gap-3 overflow-y-auto">
        <Card className="p-3">
          <Label className="text-xs text-muted">Customer</Label>
          {customer ? (
            <div className="mt-1 flex items-center justify-between">
              <div>
                <div className="text-sm font-medium">{customer.name}</div>
                <div className="text-xs text-muted">
                  {customer.code} · {customer.priceKind}
                  {customer.outstanding !== undefined ? ` · outstanding ${customer.outstanding}` : ''}
                </div>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setCustomer(null)} aria-label="Clear customer">
                <X className="h-4 w-4" aria-hidden />
              </Button>
            </div>
          ) : (
            <div className="mt-1">
              <Input
                value={customerSearch}
                onChange={(e) => void searchCustomer(e.target.value)}
                placeholder="Walk-in — search to attach (min 2 chars)"
                aria-label="Search customer"
              />
              {customerMatches.length > 0 && (
                <div className="mt-1 max-h-40 overflow-y-auto rounded-md border border-border">
                  {customerMatches.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="block w-full px-3 py-1.5 text-left text-sm hover:bg-background"
                      onClick={() => {
                        setCustomer(c);
                        setCustomerMatches([]);
                        setCustomerSearch('');
                      }}
                    >
                      {c.name} <span className="text-xs text-muted">({c.code})</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </Card>

        <Card className="space-y-1.5 p-3 text-sm">
          <Row label="Subtotal" value={formatMoney(totals.subtotal)} />
          <Row label="Item discounts" value={`−${formatMoney(totals.itemDiscounts)}`} />
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted">Invoice discount</span>
            <Input
              value={invoiceDiscount}
              onChange={(e) => setInvoiceDiscount(e.target.value.replace(/[^\d.]/g, ''))}
              className="h-7 w-24 text-right"
              aria-label="Invoice discount amount"
            />
          </div>
          <div className="flex items-center justify-between border-t border-border pt-2 text-base font-semibold">
            <span>Total</span>
            <span>{formatMoney(totals.total)}</span>
          </div>
        </Card>

        <Card className="space-y-2 p-3">
          <div className="flex items-center justify-between">
            <Label className="text-xs text-muted">Payments</Label>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setPayments((p) => [...p, { method: 'cash', amount: '0' }])}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden /> Split
            </Button>
          </div>
          {payments.map((p, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <select
                value={p.method}
                onChange={(e) =>
                  setPayment(i, { method: e.target.value as PaymentLine['method'] })
                }
                className="h-8 flex-1 rounded-md border border-border bg-card px-2 text-sm"
                aria-label={`Payment method ${i + 1}`}
              >
                <option value="cash">Cash</option>
                <option value="card">Card</option>
                <option value="bank_transfer">Bank transfer</option>
                <option value="cheque">Cheque</option>
                <option value="credit">Credit</option>
              </select>
              <Input
                value={p.amount}
                onChange={(e) => setPayment(i, { amount: e.target.value.replace(/[^\d.]/g, '') })}
                className="h-8 w-24 text-right"
                aria-label={`Payment amount ${i + 1}`}
              />
              <button
                type="button"
                className="rounded px-1 text-xs text-muted hover:text-foreground"
                onClick={() => fillRemaining(i)}
                title="Fill remaining"
              >
                max
              </button>
              {payments.length > 1 && (
                <button
                  type="button"
                  aria-label={`Remove payment ${i + 1}`}
                  className="rounded p-1 text-muted hover:text-red-500"
                  onClick={() => setPayments((prev) => prev.filter((_, j) => j !== i))}
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              )}
            </div>
          ))}
          <div className="flex justify-between text-sm">
            <span className="text-muted">Paid {formatMoney(paid)}</span>
            <span className={cn(Number(due) > 0 ? 'font-medium text-amber-600' : 'text-muted')}>
              {Number(due) > 0 ? `Due ${formatMoney(due)}` : 'Fully paid'}
            </span>
          </div>
        </Card>

        {error && (
          <div className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
            {error}
          </div>
        )}

        {(floorPrompt || canApproveDiscount) && (
          <Card className="p-3">
            <Label className="text-xs text-muted">
              Manager PIN {canApproveDiscount ? '(you can approve)' : '(discount below floor)'}
            </Label>
            <Input
              value={managerPin}
              onChange={(e) => setManagerPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="Required for below-floor discounts"
              className="mt-1"
              aria-label="Manager PIN"
            />
          </Card>
        )}

        <Button
          size="lg"
          className="w-full"
          disabled={submitting || cart.length === 0 || Number(due) !== 0}
          onClick={() => void submit(managerPin || undefined)}
        >
          {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          Complete sale (F2)
        </Button>
        {Number(due) !== 0 && cart.length > 0 && (
          <p className="text-center text-xs text-muted">
            Payments must sum exactly to the total — use "max" to fill.
          </p>
        )}
      </div>

      {/* Receipt modal */}
      {lastSale && <ReceiptModal sale={lastSale} onClose={() => setLastSale(null)} />}

      {/* Cashier shift open / close modal */}
      {showShiftModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6" role="dialog" aria-label="Cashier shift">
          <Card className="w-96 p-5">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold">{currentShift ? 'Close shift & reconcile drawer' : 'Open cashier shift'}</h3>
              <Button variant="ghost" size="icon" onClick={() => setShowShiftModal(false)}><X className="h-4 w-4" /></Button>
            </div>
            {currentShift && (
              <div className="mt-3 space-y-1 rounded-md border border-border bg-background/50 p-3 text-xs">
                <Row label="Opening float" value={formatMoney(currentShift.openingFloat)} />
                <Row label="Cash sales" value={formatMoney(currentShift.cashSalesTotal)} />
                <Row label="Cash refunds" value={`−${formatMoney(currentShift.cashRefundsTotal)}`} />
                <div className="flex justify-between border-t border-border pt-1 font-semibold">
                  <span>Expected in drawer</span>
                  <span>{formatMoney(currentShift.expectedCash)}</span>
                </div>
              </div>
            )}
            <form
              className="mt-3 flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (currentShift) closeShiftMut.mutate(currentShift.id);
                else openShiftMut.mutate();
              }}
            >
              <div>
                <Label htmlFor="shift-amt">{currentShift ? 'Counted cash in drawer (LKR)' : 'Opening cash float (LKR)'}</Label>
                <Input
                  id="shift-amt"
                  required
                  value={shiftAmount}
                  onChange={(e) => setShiftAmount(e.target.value.replace(/[^\d.]/g, ''))}
                />
              </div>
              <div>
                <Label htmlFor="shift-notes">Notes (optional)</Label>
                <Input id="shift-notes" value={shiftNotes} onChange={(e) => setShiftNotes(e.target.value)} />
              </div>
              {(openShiftMut.error || closeShiftMut.error) && (
                <p className="text-xs text-red-500">
                  {((openShiftMut.error ?? closeShiftMut.error) as Error).message}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setShowShiftModal(false)}>Cancel</Button>
                <Button type="submit" disabled={openShiftMut.isPending || closeShiftMut.isPending}>
                  {currentShift ? 'Close shift' : 'Open shift'}
                </Button>
              </div>
            </form>
          </Card>
        </div>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="flex justify-between">
      <span className="text-muted">{label}</span>
      <span>{value}</span>
    </div>
  );
}

function ReceiptModal({ sale, onClose }: { sale: SaleResult; onClose: () => void }): React.JSX.Element {
  const org = useAuthStore((s) => s.me?.organization);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6"
      role="dialog"
      aria-label="Receipt"
    >
      <Card className="max-h-full w-96 overflow-y-auto p-6">
        <div className="text-center">
          <div className="text-base font-semibold">{org?.name}</div>
          <div className="text-xs text-muted">{org?.address}</div>
          <div className="mt-2 text-sm font-medium">{sale.invoiceNo}</div>
          <div className="text-xs text-muted">
            {new Date(sale.createdAt).toLocaleString('en-GB', { timeZone: 'Asia/Colombo' })}
          </div>
        </div>
        <div className="my-3 border-t border-dashed border-border" />
        <div className="space-y-1 text-sm">
          {sale.items.map((item, i) => (
            <div key={i} className="flex justify-between gap-2">
              <span className="min-w-0 flex-1 truncate">
                {item.productName} × {item.qty}
              </span>
              <span>{item.lineTotal}</span>
            </div>
          ))}
        </div>
        <div className="my-3 border-t border-dashed border-border" />
        <div className="space-y-1 text-sm">
          <Row label="Subtotal" value={sale.subtotal} />
          <Row label="Discounts" value={`−${sale.itemDiscountTotal}`} />
          {Number(sale.taxTotal) > 0 && <Row label="Tax" value={sale.taxTotal} />}
          <div className="flex justify-between border-t border-border pt-1 font-semibold">
            <span>Total</span>
            <span>{formatMoney(sale.total)}</span>
          </div>
          {sale.payments.map((p, i) => (
            <Row key={i} label={p.method} value={p.amount} />
          ))}
        </div>
        <div className="mt-2 text-xs text-muted">Customer: {sale.customerName}</div>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button className="flex-1" size="sm" onClick={() => printInvoice(sale, org, 'thermal80')}>
            <Printer className="h-3.5 w-3.5" /> 80mm Receipt
          </Button>
          <Button className="flex-1" size="sm" variant="outline" onClick={() => printInvoice(sale, org, 'a4')}>
            <Printer className="h-3.5 w-3.5" /> A4 Invoice
          </Button>
          <Button variant="outline" size="sm" className="w-full" onClick={onClose}>
            New bill
          </Button>
        </div>
      </Card>
    </div>
  );
}
