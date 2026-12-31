/**
 * Local ACID SQLite store inside Electron's main process (`node:sqlite` WAL).
 *
 * Persists:
 *  - Branch catalog / pricing / stock snapshot so POS billing keeps working
 *    with zero internet connectivity.
 *  - Persistent outbox queue of offline cash sales with device-scoped
 *    idempotency keys and sequential local receipt numbers (OFF-<BRANCH>-xxxxxx).
 *  - Local stock decrements applied immediately when offline bills are queued.
 *
 * The renderer NEVER touches SQLite directly — only allow-listed IPC handlers
 * in `main/ipc.ts` call into this module.
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface OfflineProduct {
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
  qtyOnHand: string;
  qtyReserved: string;
}

export interface OfflineCustomer {
  id: string;
  code: string;
  name: string;
  phone: string | null;
  customerType: string;
  priceKind: 'retail' | 'wholesale' | 'contractor';
}

export interface OfflineSnapshotPayload {
  snapshotAt: string;
  organization: {
    id: string;
    name: string;
    address?: string | null;
    phone?: string | null;
    taxNumber?: string | null;
    defaultCurrency?: string;
  } | null;
  branch: { id: string; code: string; name: string };
  warehouse: { id: string; code: string; name: string } | null;
  products: OfflineProduct[];
  customers: OfflineCustomer[];
}

export interface OfflineSaleQueueInput {
  branchId: string;
  branchCode: string;
  customerId: string | null;
  customerName: string;
  items: Array<{
    productId: string;
    productName: string;
    sku: string;
    unitAbbr: string;
    qty: string;
    discountPct: number;
    expectedUnitPrice: string;
    lineTotal: string;
  }>;
  subtotal: string;
  itemDiscountTotal: string;
  invoiceDiscount: string;
  deliveryCharge: string;
  taxTotal: string;
  offlineTotal: string;
  payments: Array<{ method: 'cash'; amount: string; reference?: string }>;
}

export interface OutboxEntry {
  idempotencyKey: string;
  localReceiptNo: string;
  branchId: string;
  occurredAt: string;
  payload: OfflineSaleQueueInput;
  status: 'pending' | 'synced' | 'conflict' | 'discarded';
  attempts: number;
  lastError: string | null;
  serverInvoiceNo: string | null;
  serverSyncEventId: string | null;
  conflictCode: string | null;
  conflictDetails: unknown;
  createdAt: string;
  syncedAt: string | null;
}

export interface OutboxResultUpdate {
  status: 'pending' | 'synced' | 'conflict' | 'discarded';
  lastError?: string | null;
  serverInvoiceNo?: string | null;
  serverSyncEventId?: string | null;
  conflictCode?: string | null;
  conflictDetails?: unknown;
}

export class OfflineDatabase {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        sku TEXT NOT NULL,
        barcode TEXT,
        name TEXT NOT NULL,
        retail_price TEXT NOT NULL,
        wholesale_price TEXT NOT NULL,
        contractor_price TEXT NOT NULL,
        min_sell_price TEXT NOT NULL,
        tax_rate TEXT NOT NULL,
        unit_abbr TEXT NOT NULL,
        qty_on_hand TEXT NOT NULL,
        qty_reserved TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_products_barcode ON products(barcode);
      CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku);

      CREATE TABLE IF NOT EXISTS customers (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        phone TEXT,
        customer_type TEXT NOT NULL,
        price_kind TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox (
        idempotency_key TEXT PRIMARY KEY,
        local_receipt_no TEXT NOT NULL,
        branch_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        server_invoice_no TEXT,
        server_sync_event_id TEXT,
        conflict_code TEXT,
        conflict_details_json TEXT,
        created_at TEXT NOT NULL,
        synced_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, created_at);
    `);

    // Ensure a stable terminal device key exists on first boot.
    const existingKey = this.getMeta('device_key');
    if (!existingKey) {
      this.setMeta('device_key', `pos-${randomUUID()}`);
    }
  }

  private getMeta(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(key) as { value?: string } | undefined;
    return row?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  getDeviceKey(): string {
    return this.getMeta('device_key') ?? 'pos-unknown';
  }

  /** Replaces cached catalog & customer snapshot atomically inside a SQLite tx. */
  saveSnapshot(snapshot: OfflineSnapshotPayload): {
    deviceKey: string;
    snapshotAt: string;
    productCount: number;
    customerCount: number;
  } {
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM products');
      const insertProd = this.db.prepare(
        `INSERT INTO products
           (id, sku, barcode, name, retail_price, wholesale_price, contractor_price,
            min_sell_price, tax_rate, unit_abbr, qty_on_hand, qty_reserved)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const p of snapshot.products) {
        insertProd.run(
          p.id, p.sku, p.barcode ?? null, p.name,
          String(p.retailPrice), String(p.wholesalePrice), String(p.contractorPrice),
          String(p.minSellPrice), String(p.taxRate ?? '0'), p.unitAbbr,
          String(p.qtyOnHand ?? '0'), String(p.qtyReserved ?? '0'),
        );
      }

      this.db.exec('DELETE FROM customers');
      const insertCust = this.db.prepare(
        `INSERT INTO customers (id, code, name, phone, customer_type, price_kind)
         VALUES (?,?,?,?,?,?)`,
      );
      for (const c of snapshot.customers) {
        insertCust.run(c.id, c.code, c.name, c.phone ?? null, c.customerType, c.priceKind);
      }

      this.setMeta('last_snapshot_at', snapshot.snapshotAt);
      this.setMeta('organization_json', JSON.stringify(snapshot.organization));
      this.setMeta('branch_json', JSON.stringify(snapshot.branch));
      this.setMeta('warehouse_json', JSON.stringify(snapshot.warehouse));

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      deviceKey: this.getDeviceKey(),
      snapshotAt: snapshot.snapshotAt,
      productCount: snapshot.products.length,
      customerCount: snapshot.customers.length,
    };
  }

  getSnapshot(): {
    deviceKey: string;
    lastSnapshotAt: string | null;
    organization: OfflineSnapshotPayload['organization'];
    branch: OfflineSnapshotPayload['branch'] | null;
    warehouse: OfflineSnapshotPayload['warehouse'];
    products: OfflineProduct[];
    customers: OfflineCustomer[];
  } {
    const productRows = this.db
      .prepare('SELECT * FROM products ORDER BY lower(name) ASC')
      .all() as Array<Record<string, string | null>>;
    const customerRows = this.db
      .prepare('SELECT * FROM customers ORDER BY lower(name) ASC')
      .all() as Array<Record<string, string | null>>;

    const orgRaw = this.getMeta('organization_json');
    const branchRaw = this.getMeta('branch_json');
    const whRaw = this.getMeta('warehouse_json');

    return {
      deviceKey: this.getDeviceKey(),
      lastSnapshotAt: this.getMeta('last_snapshot_at'),
      organization: orgRaw ? (JSON.parse(orgRaw) as OfflineSnapshotPayload['organization']) : null,
      branch: branchRaw ? (JSON.parse(branchRaw) as OfflineSnapshotPayload['branch']) : null,
      warehouse: whRaw ? (JSON.parse(whRaw) as OfflineSnapshotPayload['warehouse']) : null,
      products: productRows.map((r) => ({
        id: String(r.id),
        sku: String(r.sku),
        barcode: r.barcode ?? null,
        name: String(r.name),
        retailPrice: String(r.retail_price),
        wholesalePrice: String(r.wholesale_price),
        contractorPrice: String(r.contractor_price),
        minSellPrice: String(r.min_sell_price),
        taxRate: String(r.tax_rate),
        unitAbbr: String(r.unit_abbr),
        qtyOnHand: String(r.qty_on_hand),
        qtyReserved: String(r.qty_reserved),
      })),
      customers: customerRows.map((r) => ({
        id: String(r.id),
        code: String(r.code),
        name: String(r.name),
        phone: r.phone ?? null,
        customerType: String(r.customer_type),
        priceKind: (r.price_kind as OfflineCustomer['priceKind']) ?? 'retail',
      })),
    };
  }

  /**
   * Queues an offline cash sale into the persistent SQLite outbox and
   * decrements local cached stock atomically.
   */
  queueOfflineSale(input: OfflineSaleQueueInput): OutboxEntry {
    const deviceKey = this.getDeviceKey();
    const idempotencyKey = `${deviceKey}:${randomUUID()}`;
    const now = new Date().toISOString();

    this.db.exec('BEGIN');
    let localReceiptNo: string;
    try {
      const seq = Number(this.getMeta('offline_seq') ?? '0') + 1;
      this.setMeta('offline_seq', String(seq));
      localReceiptNo = `OFF-${input.branchCode.toUpperCase()}-${String(seq).padStart(6, '0')}`;

      this.db
        .prepare(
          `INSERT INTO outbox
             (idempotency_key, local_receipt_no, branch_id, occurred_at, payload_json,
              status, attempts, created_at)
           VALUES (?,?,?,?,?,'pending',0,?)`,
        )
        .run(
          idempotencyKey,
          localReceiptNo,
          input.branchId,
          now,
          JSON.stringify(input),
          now,
        );

      // Decrement local cached stock so back-to-back offline sales see updated qty.
      const decStock = this.db.prepare(
        `UPDATE products
            SET qty_on_hand = CAST(MAX(0, CAST(qty_on_hand AS REAL) - CAST(? AS REAL)) AS TEXT)
          WHERE id = ?`,
      );
      for (const item of input.items) {
        decStock.run(item.qty, item.productId);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      idempotencyKey,
      localReceiptNo,
      branchId: input.branchId,
      occurredAt: now,
      payload: input,
      status: 'pending',
      attempts: 0,
      lastError: null,
      serverInvoiceNo: null,
      serverSyncEventId: null,
      conflictCode: null,
      conflictDetails: null,
      createdAt: now,
      syncedAt: null,
    };
  }

  listOutbox(): OutboxEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM outbox ORDER BY created_at DESC LIMIT 200')
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      idempotencyKey: String(r.idempotency_key),
      localReceiptNo: String(r.local_receipt_no),
      branchId: String(r.branch_id),
      occurredAt: String(r.occurred_at),
      payload: JSON.parse(String(r.payload_json)) as OfflineSaleQueueInput,
      status: r.status as OutboxEntry['status'],
      attempts: Number(r.attempts ?? 0),
      lastError: r.last_error ? String(r.last_error) : null,
      serverInvoiceNo: r.server_invoice_no ? String(r.server_invoice_no) : null,
      serverSyncEventId: r.server_sync_event_id ? String(r.server_sync_event_id) : null,
      conflictCode: r.conflict_code ? String(r.conflict_code) : null,
      conflictDetails: r.conflict_details_json ? JSON.parse(String(r.conflict_details_json)) : null,
      createdAt: String(r.created_at),
      syncedAt: r.synced_at ? String(r.synced_at) : null,
    }));
  }

  markOutboxResult(idempotencyKey: string, update: OutboxResultUpdate): void {
    const syncedAt = update.status === 'synced' ? new Date().toISOString() : null;
    this.db
      .prepare(
        `UPDATE outbox
            SET status = ?,
                attempts = attempts + 1,
                last_error = ?,
                server_invoice_no = COALESCE(?, server_invoice_no),
                server_sync_event_id = COALESCE(?, server_sync_event_id),
                conflict_code = ?,
                conflict_details_json = ?,
                synced_at = COALESCE(?, synced_at)
          WHERE idempotency_key = ?`,
      )
      .run(
        update.status,
        update.lastError ?? null,
        update.serverInvoiceNo ?? null,
        update.serverSyncEventId ?? null,
        update.conflictCode ?? null,
        update.conflictDetails ? JSON.stringify(update.conflictDetails) : null,
        syncedAt,
        idempotencyKey,
      );
  }

  deleteOutboxItem(idempotencyKey: string): void {
    this.db.prepare('DELETE FROM outbox WHERE idempotency_key = ?').run(idempotencyKey);
  }

  close(): void {
    this.db.close();
  }
}
