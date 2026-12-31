/**
 * POS billing API client (renderer).
 * Every bill POST carries a fresh Idempotency-Key so network retries can
 * never double-charge.
 */
import { api } from '@/api/client';
import type { Branch } from '@hinton/shared-types';

export interface PosProduct {
  id: string;
  sku: string;
  barcode: string | null;
  name: string;
  retailPrice: string;
  wholesalePrice: string;
  contractorPrice: string;
  minSellPrice: string;
  taxRate: string;
  unitAbbr: string;
  qtyOnHand: string | null;
  qtyReserved: string | null;
  isActive: boolean;
  // costs present only for products.cost.view holders
  purchasePrice?: string;
  landedCost?: string;
  avgCost?: string;
}

export interface PosCustomer {
  id: string;
  code: string;
  name: string;
  customerType: string;
  phone: string | null;
  priceKind: 'retail' | 'wholesale' | 'contractor';
  creditLimit?: string;
  outstanding?: string;
}

export interface CartLine {
  product: PosProduct;
  qty: string;
  discountPct: number;
}

export interface PaymentLine {
  method: 'cash' | 'card' | 'bank_transfer' | 'cheque' | 'credit';
  amount: string;
}

export interface SaleResult {
  id: string;
  invoiceNo: string;
  total: string;
  subtotal: string;
  itemDiscountTotal: string;
  taxTotal: string;
  paidAmount: string;
  priceKind: string;
  customerName: string;
  createdAt: string;
  items: Array<{
    productId: string;
    productName: string;
    sku: string;
    qty: string;
    unitPrice: string;
    discountPct: string;
    lineTotal: string;
  }>;
  payments: Array<{ method: string; amount: string }>;
}

export const posApi = {
  async lookupProduct(code: string, branchId?: string): Promise<PosProduct> {
    const { data } = await api<PosProduct>(
      `/products/lookup?code=${encodeURIComponent(code)}${branchId ? `&branchId=${branchId}` : ''}`,
    );
    return data;
  },

  async searchProducts(search: string): Promise<PosProduct[]> {
    const { data } = await api<PosProduct[]>(
      `/products?search=${encodeURIComponent(search)}&pageSize=15&activeOnly=true`,
    );
    return data;
  },

  async listCustomers(search: string): Promise<PosCustomer[]> {
    const { data } = await api<PosCustomer[]>(
      `/customers?search=${encodeURIComponent(search)}&pageSize=15`,
    );
    return data;
  },

  async listBranches(): Promise<Branch[]> {
    const { data } = await api<Branch[]>('/branches');
    return data;
  },

  async createSale(input: {
    branchId: string;
    customerId: string | null;
    items: Array<{ productId: string; qty: string; discountPct: number }>;
    invoiceDiscount: string;
    deliveryCharge: string;
    payments: PaymentLine[];
    managerPin?: string;
  }): Promise<{ sale: SaleResult; replayed: boolean }> {
    // One key per bill attempt: network retries replay the same bill
    // server-side instead of double-charging.
    const key =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const body = {
      branchId: input.branchId,
      customerId: input.customerId,
      items: input.items,
      invoiceDiscount: input.invoiceDiscount,
      deliveryCharge: input.deliveryCharge,
      payments: input.payments,
      ...(input.managerPin ? { managerPin: input.managerPin } : {}),
    };
    const { data, meta } = await api<SaleResult>('/sales', {
      method: 'POST',
      body,
      headers: { 'Idempotency-Key': key },
    });
    return { sale: data, replayed: Boolean((meta as { replayed?: boolean } | undefined)?.replayed) };
  },
};
