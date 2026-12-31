/**
 * Sales service — POS billing with full transactional integrity.
 *
 * POST /sales runs ONE database transaction that:
 *   locks stock rows (FOR UPDATE) → validates prices/margins/stock/credit
 *   → mints a gap-free invoice number → writes invoice + items
 *   → posts immutable stock movements → records payments
 * All arithmetic is decimal-safe string math (@hinton/shared-utils); the
 * client-sent prices are NEVER trusted — totals are computed from DB prices.
 *
 * Idempotency: the client's Idempotency-Key is claimed before the tx; retries
 * with the same key+body replay the stored response; a different body is a
 * 409. A crashed attempt releases its claim so it can be retried.
 */
import { createHash } from 'node:crypto';
import argon2 from '@node-rs/argon2';
import {
  addMoney,
  applyPercent,
  compareMoney,
  multiplyQtyPrice,
  subtractMoney,
} from '@hinton/shared-utils';
import { tx } from '../../database/pool.js';
import { recordAudit } from '../audit/audit-service.js';
import { ApiError, notFound, validationFailed } from '../../utils/errors.js';
import { SalesRepository } from './sales-repository.js';
import {
  colomboToday,
  insertBankTransactionTx,
  postJournalEntryTx,
  resolveBankAccountTx,
  reverseJournalBySourceTx,
  roundCostToMoney2,
} from '../accounting/journal-poster.js';

const domainError = (status, code, message, details) =>
  new ApiError(status, code, message, details);

/** qty(≤4dp) × unitPrice(≤2dp) rounded half-up to 4 dp — used for COGS. */
function multiplyQtyCost(qty, unitCost) {
  const QTY_RE = /^\d{1,12}(\.\d{1,4})?$/;
  const COST_RE = /^\d{1,11}(\.\d{1,4})?$/;
  if (!QTY_RE.test(qty) || !COST_RE.test(unitCost)) {
    throw new Error(`Invalid quantity/cost: ${qty} × ${unitCost}`);
  }
  const [qw, qf = ''] = qty.split('.');
  const [cw, cf = ''] = unitCost.split('.');
  const q = BigInt(qw + qf.padEnd(4, '0'));
  const c = BigInt(cw + cf.padEnd(4, '0'));
  const product = q * c; // scale 1e8
  const half = 5000n; // half-up at 1e4
  const scaled = (product + half) / 10000n; // scale 1e4
  const whole = scaled / 10000n;
  const frac = (scaled % 10000n).toString().padStart(4, '0');
  return `${whole}.${frac}`;
}

/** Adds two ≤4dp decimal strings exactly (COGS roll-up). */
function addCost(a, b) {
  const toScaled = (v) => {
    const [w, f = ''] = v.split('.');
    return BigInt(w) * 10000n + BigInt(f.padEnd(4, '0') || '0');
  };
  const sum = toScaled(a) + toScaled(b);
  const whole = sum / 10000n;
  const frac = (sum % 10000n).toString().padStart(4, '0');
  return `${whole}.${frac}`;
}

export class SalesService {
  constructor({ repository = new SalesRepository() } = {}) {
    this.repo = repository;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  // ---------------------------------------------------------------------
  // POST /sales — create invoice
  // ---------------------------------------------------------------------
  async createSale({ auth, input, idempotencyKey, requestId, ip }) {
    const ctx = this.#ctx(auth);
    if (!idempotencyKey) {
      throw validationFailed([{ path: 'header', message: 'Idempotency-Key header is required' }]);
    }
    const endpoint = 'POST /sales';
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ body: input, org: ctx.organizationId, user: ctx.userId }))
      .digest('hex');

    // Claim the idempotency key (outside the main tx: it serializes retries).
    const claimed = await this.repo.claimIdempotency(ctx, idempotencyKey, endpoint, requestHash);
    if (!claimed) {
      const existing = await this.repo.findIdempotency(ctx, idempotencyKey);
      if (existing && existing.request_hash !== requestHash) {
        throw domainError(409, 'IDEMPOTENCY_REPLAY', 'This key was used with a different request');
      }
      if (existing && existing.response_status === 0) {
        throw domainError(409, 'IDEMPOTENCY_IN_PROGRESS', 'A request with this key is already in progress');
      }
      if (existing) {
        return { replayed: true, ...existing.response_body };
      }
    }

    try {
      const result = await this.#executeSale({ auth, input, idempotencyKey });
      // Persist the exact response for future replays.
      const responseBody = { data: result.invoice };
      await this.repo.storeIdempotencyResponse(ctx, idempotencyKey, 201, responseBody);
      // Audit AFTER commit: an audit row must never reference a rolled-back sale.
      await recordAudit({
        organizationId: ctx.organizationId, userId: ctx.userId,
        action: 'sales.invoice_created', entityType: 'sales_invoice',
        entityId: result.invoice.id, requestId, ip,
        after: {
          invoiceNo: result.invoice.invoice_no,
          total: result.invoice.total,
          paymentMethods: input.payments.map((p) => p.method),
        },
      }).catch(() => {});
      return { replayed: false, ...responseBody };
    } catch (err) {
      // Failed attempts release the claim so the terminal can retry safely.
      await this.repo.releaseIdempotency(ctx, idempotencyKey).catch(() => {});
      throw err;
    }
  }

  async #executeSale({ auth, input }) {
    const ctx = this.#ctx(auth);
    const orgId = ctx.organizationId;
    const userId = ctx.userId;

    return tx(ctx, async (client) => {
      // ---- branch & warehouse ----
      const branch = await this.repo.findBranch(client, orgId, input.branchId);
      if (!branch) throw notFound('Branch not found');
      const warehouse = await this.repo.defaultWarehouseForBranch(client, orgId, input.branchId);
      if (!warehouse) {
        throw domainError(422, 'NO_WAREHOUSE', 'This branch has no active warehouse');
      }

      // ---- customer & price tier ----
      let customer = null;
      if (input.customerId) {
        customer = await this.repo.findCustomer(client, orgId, input.customerId);
        if (!customer) throw notFound('Customer not found');
        if (customer.customer_type === 'walk_in') {
          throw validationFailed([{ path: 'customerId', message: 'Walk-in customer is the default; select a real customer or omit' }]);
        }
      } else {
        customer = await this.repo.findWalkInCustomer(client, orgId) ?? null;
      }
      const priceKind = customer ? customer.price_kind : 'retail';
      const priceColumn = `${priceKind}_price`;

      // ---- products + locked balances ----
      const productIds = [...new Set(input.items.map((i) => i.productId))];
      const products = await this.repo.loadProductsForUpdate(
        client, orgId, productIds, warehouse.id, branch.allow_negative_stock,
      );
      const productById = new Map(products.map((p) => [p.id, p]));

      // ---- margin floor & approval resolution (once, before line math) ----
      let approvalGranted = auth.permissions.has('sales.discount.approve');
      const belowFloorItems = [];
      for (const item of input.items) {
        const p = productById.get(item.productId);
        if (!p) throw validationFailed([{ path: 'items', message: `Unknown product ${item.productId}` }]);
        if (!p.is_active) {
          throw domainError(422, 'PRODUCT_INACTIVE', `Product ${p.name} is inactive`);
        }
        const unitPrice = p[priceColumn];
        const gross = multiplyQtyPrice(item.qty, unitPrice);
        const discount = applyPercent(gross, String(item.discountPct ?? 0));
        const net = subtractMoney(gross, discount);
        // Per-unit net price must not undercut the minimum sell price.
        const qtyNum = Number(item.qty);
        const netPerUnit = Number(net) / (qtyNum || 1);
        if (p.min_sell_price > 0 && netPerUnit + 1e-9 < Number(p.min_sell_price)) {
          belowFloorItems.push({
            product: p.name,
            unitPrice,
            minSellPrice: p.min_sell_price,
            discountPct: item.discountPct ?? 0,
          });
        }
      }

      if (belowFloorItems.length > 0 && !approvalGranted) {
        if (input.managerPin) {
          const candidates = await this.repo.managerCandidates(client, orgId);
          let approvedBy = null;
          for (const candidate of candidates) {
            if (await argon2.verify(candidate.pin_hash, input.managerPin)) {
              approvedBy = candidate;
              break;
            }
          }
          if (!approvedBy) {
            throw domainError(422, 'MANAGER_APPROVAL_INVALID',
              'Manager PIN is invalid or the manager cannot approve discounts', belowFloorItems);
          }
          approvalGranted = true;
        } else {
          throw domainError(422, 'DISCOUNT_BELOW_FLOOR',
            'Discount falls below the minimum selling price and needs manager approval',
            belowFloorItems);
        }
      }

      // ---- line math (decimal-safe strings) ----
      let subtotal = '0.00';
      let itemDiscountTotal = '0.00';
      let taxTotal = '0.00';
      let costTotal = '0.00';
      const lines = [];

      for (const item of input.items) {
        const p = productById.get(item.productId);
        const unitPrice = p[priceColumn];
        const gross = multiplyQtyPrice(item.qty, unitPrice);
        const discountAmount = applyPercent(gross, String(item.discountPct ?? 0));
        const net = subtractMoney(gross, discountAmount);
        const taxAmount = p.tax_rate > 0 ? applyPercent(net, String(p.tax_rate)) : '0.00';
        const lineTotal = addMoney(net, taxAmount);

        // Stock check against the locked balance row.
        const onHand = p.balance_id ? Number(p.qty_on_hand) : 0;
        const reserved = p.balance_id ? Number(p.qty_reserved) : 0;
        const available = onHand - reserved;
        if (!branch.allow_negative_stock && available < Number(item.qty)) {
          throw domainError(422, 'INSUFFICIENT_STOCK',
            `Insufficient stock for ${p.name}`,
            [{ product: p.name, sku: p.sku, available: String(available), requested: item.qty }]);
        }

        const unitCost = p.balance_id ? p.avg_cost : '0';
        const costAmount = multiplyQtyCost(item.qty, unitCost);

        subtotal = addMoney(subtotal, gross);
        itemDiscountTotal = addMoney(itemDiscountTotal, discountAmount);
        taxTotal = addMoney(taxTotal, taxAmount);
        costTotal = addCost(costTotal, costAmount); // 4dp COGS roll-up

        // Carry forward deductions when the same product occurs on multiple lines.
        p.qty_on_hand = (onHand - Number(item.qty)).toFixed(4);
        lines.push({
          product: p,
          qty: item.qty,
          unitPrice,
          discountPct: String(item.discountPct ?? 0),
          discountAmount,
          taxRate: String(p.tax_rate),
          taxAmount,
          lineTotal,
          unitCost,
          costAmount,
          newOnHand: p.qty_on_hand,
        });
      }

      const totalPreDiscount = addMoney(
        addMoney(subtractMoney(subtotal, itemDiscountTotal), taxTotal),
        input.deliveryCharge,
      );
      const total = subtractMoney(totalPreDiscount, input.invoiceDiscount);
      if (Number(total) < 0) {
        throw validationFailed([{ path: 'invoiceDiscount', message: 'Invoice discount exceeds the bill total' }]);
      }

      // ---- payments ----
      const hasCredit = input.payments.some((p) => p.method === 'credit');
      if (hasCredit && (!customer || customer.customer_type === 'walk_in')) {
        throw validationErrorCreditCustomer();
      }
      const paidSum = input.payments.reduce((acc, p) => addMoney(acc, p.amount), '0.00');
      if (paidSum !== total) {
        throw domainError(422, 'PAYMENT_MISMATCH',
          'Payments must sum exactly to the bill total (return change as a lower cash amount)',
          [{ total, paid: paidSum }]);
      }
      if (hasCredit) {
        const creditAmount = input.payments
          .filter((p) => p.method === 'credit')
          .reduce((acc, p) => addMoney(acc, p.amount), '0.00');
        const outstanding = await this.repo.customerOutstanding(client, orgId, customer.id);
        const newOutstanding = addMoney(outstanding, creditAmount);
        if (Number(newOutstanding) > Number(customer.credit_limit)) {
          throw domainError(422, 'CREDIT_LIMIT_EXCEEDED',
            `Credit sale exceeds the approved limit for ${customer.name}`,
            [{ outstanding, creditAmount, creditLimit: customer.credit_limit }]);
        }
      }

      // ---- invoice number ----
      const invoiceNo = await this.repo.nextDocumentNo(
        client, orgId, input.branchId, 'invoice', 'INV-',
      );

      // Cash actually received now; the credit portion becomes receivable
      // (due_amount) so the customer's outstanding accumulates correctly.
      const nonCreditPaid = input.payments
        .filter((p) => p.method !== 'credit')
        .reduce((acc, p) => addMoney(acc, p.amount), '0.00');
      const creditAmount = input.payments
        .filter((p) => p.method === 'credit')
        .reduce((acc, p) => addMoney(acc, p.amount), '0.00');
      const dueAmount = creditAmount; // payments must sum to total, so this is exact

      // ---- write invoice ----
      const todayStr = colomboToday();
      const creditDays = customer?.credit_days ?? 0;
      const due = new Date(`${todayStr}T00:00:00Z`);
      due.setUTCDate(due.getUTCDate() + creditDays);
      const dueDate = due.toISOString().slice(0, 10);

      const invoice = await this.repo.insertInvoice(client, {
        organizationId: orgId,
        branchId: input.branchId,
        invoiceNo,
        customerId: customer ? customer.id : null,
        cashierUserId: userId,
        priceKind,
        subtotal,
        itemDiscountTotal,
        invoiceDiscount: input.invoiceDiscount,
        deliveryCharge: input.deliveryCharge,
        taxTotal,
        total,
        costTotal,
        paidAmount: nonCreditPaid,
        dueAmount,
        dueDate,
      });

      for (const line of lines) {
        await this.repo.insertInvoiceItem(client, {
          organizationId: orgId,
          invoiceId: invoice.id,
          productId: line.product.id,
          productName: line.product.name,
          sku: line.product.sku,
          unit: line.product.unit_abbr,
          qty: line.qty,
          unitPrice: line.unitPrice,
          discountPct: line.discountPct,
          discountAmount: line.discountAmount,
          taxRate: line.taxRate,
          taxAmount: line.taxAmount,
          lineTotal: line.lineTotal,
          unitCost: line.unitCost,
          costAmount: line.costAmount,
        });
        await this.repo.insertMovement(client, {
          organizationId: orgId,
          productId: line.product.id,
          warehouseId: warehouse.id,
          movementType: 'sale',
          qtyDelta: `-${line.qty}`,
          unitCost: line.unitCost,
          refType: 'sales_invoice',
          refId: invoice.id,
          balanceAfter: line.newOnHand,
          performedBy: userId,
        });
        await this.repo.setBalanceQty(client, line.product.balance_id, line.newOnHand);
      }

      const needsBank = input.payments.some((p) => p.method === 'card' || p.method === 'bank_transfer');
      const defaultBank = needsBank ? await resolveBankAccountTx(client, orgId) : null;
      const journalLines = [];

      for (const p of input.payments) {
        const isBankMethod = p.method === 'card' || p.method === 'bank_transfer';
        const payment = await this.repo.insertPayment(client, {
          organizationId: orgId,
          branchId: input.branchId,
          customerId: customer ? customer.id : null,
          bankAccountId: isBankMethod ? (defaultBank?.id ?? null) : null,
          direction: 'in',
          method: p.method,
          amount: p.amount,
          reference: p.reference ?? null,
          invoiceId: invoice.id,
          recordedBy: userId,
        });
        await this.repo.insertAllocation(client, {
          organizationId: orgId,
          paymentId: payment.id,
          invoiceId: invoice.id,
          allocatedAmount: p.amount,
        });

        // Debit leg per payment method.
        if (p.method === 'cash') {
          journalLines.push({ systemKey: 'cash_on_hand', debit: p.amount, credit: '0.00' });
        } else if (isBankMethod) {
          journalLines.push(
            defaultBank?.account_id
              ? { accountId: defaultBank.account_id, debit: p.amount, credit: '0.00' }
              : { systemKey: 'bank_default', debit: p.amount, credit: '0.00' },
          );
          if (defaultBank) {
            await insertBankTransactionTx(client, {
              organizationId: orgId,
              bankAccountId: defaultBank.id,
              branchId: input.branchId,
              occurredOn: todayStr,
              direction: 'in',
              amount: p.amount,
              description: `POS sale ${invoiceNo} (${p.method})`,
              reference: p.reference ?? invoiceNo,
              sourceType: 'sale',
              sourceId: invoice.id,
              recordedBy: userId,
            });
          }
        } else if (p.method === 'cheque') {
          journalLines.push({
            systemKey: 'pdc_receivable',
            debit: p.amount,
            credit: '0.00',
            customerId: customer?.id ?? null,
          });
        } else if (p.method === 'credit') {
          journalLines.push({
            systemKey: 'accounts_receivable',
            debit: p.amount,
            credit: '0.00',
            customerId: customer?.id ?? null,
          });
        }
      }

      // Credit legs: merchandise revenue, delivery income, tax payable.
      const netMerchandise = subtractMoney(subtractMoney(total, taxTotal), input.deliveryCharge);
      if (compareMoney(netMerchandise, '0.00') > 0) {
        journalLines.push({ systemKey: 'sales_revenue', debit: '0.00', credit: netMerchandise });
      } else if (compareMoney(netMerchandise, '0.00') < 0) {
        journalLines.push({
          systemKey: 'sales_returns',
          debit: netMerchandise.slice(1),
          credit: '0.00',
        });
      }
      if (compareMoney(input.deliveryCharge, '0.00') > 0) {
        journalLines.push({ systemKey: 'delivery_revenue', debit: '0.00', credit: input.deliveryCharge });
      }
      if (compareMoney(taxTotal, '0.00') > 0) {
        journalLines.push({ systemKey: 'tax_payable', debit: '0.00', credit: taxTotal });
      }

      // COGS & Inventory reduction (perpetual inventory accounting).
      const cogs2 = roundCostToMoney2(costTotal);
      if (compareMoney(cogs2, '0.00') > 0) {
        journalLines.push({ systemKey: 'cogs', debit: cogs2, credit: '0.00' });
        journalLines.push({ systemKey: 'inventory', debit: '0.00', credit: cogs2 });
      }

      await postJournalEntryTx(client, {
        organizationId: orgId,
        branchId: input.branchId,
        entryDate: todayStr,
        memo: `POS sale ${invoiceNo}${customer ? ` — ${customer.name}` : ''}`,
        sourceType: 'sale',
        sourceId: invoice.id,
        postedBy: userId,
        lines: journalLines,
      });

      // Build the response from rows inside THIS transaction (re-querying on
      // a different connection would not see the uncommitted data).
      const responseItems = lines.map((line) => ({
        product_id: line.product.id,
        product_name: line.product.name,
        sku: line.product.sku,
        unit: line.product.unit_abbr,
        qty: line.qty,
        unit_price: line.unitPrice,
        discount_pct: line.discountPct,
        discount_amount: line.discountAmount,
        tax_rate: line.taxRate,
        tax_amount: line.taxAmount,
        line_total: line.lineTotal,
      }));
      const responsePayments = input.payments.map((p) => ({
        direction: 'in',
        method: p.method,
        amount: p.amount,
        reference: p.reference ?? null,
      }));

      return {
        invoice: {
          ...invoice,
          branch_code: branch.code,
          branch_name: branch.name,
          customer_name: customer ? customer.name : 'Walk-in Customer',
          customer_code: customer ? customer.code : null,
          items: responseItems,
          payments: responsePayments,
          warehouse: { id: warehouse.id, code: warehouse.code, name: warehouse.name },
        },
      };
    });
  }

  // ---------------------------------------------------------------------
  // GET /sales, GET /sales/:id
  // ---------------------------------------------------------------------
  async list({ auth, ...filters }) {
    // Sales totals are business data every sales.read holder may see; costs
    // never appear in list rows.
    const { rows, pagination } = await this.repo.list(this.#ctx(auth), filters);
    return { rows, pagination };
  }

  async get({ auth, invoiceId }) {
    const ctx = this.#ctx(auth);
    const invoice = await this.repo.findInvoice(ctx, invoiceId);
    if (!invoice) throw notFound('Invoice not found');
    const [items, payments, returns] = await Promise.all([
      this.repo.invoiceItems(ctx, invoiceId),
      this.repo.invoicePayments(ctx, invoiceId),
      this.repo.invoiceReturns(ctx, invoiceId),
    ]);
    return { ...invoice, items, payments, returns };
  }

  // ---------------------------------------------------------------------
  // POST /sales/:id/void
  // ---------------------------------------------------------------------
  async void({ auth, invoiceId, reason, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const invoice = await this.repo.loadInvoiceForUpdate(client, ctx.organizationId, invoiceId);
      if (!invoice) throw notFound('Invoice not found');
      if (invoice.status === 'voided') {
        throw domainError(409, 'CONFLICT', 'Invoice is already voided');
      }
      const items = await this.repo.invoiceItemsForUpdate(client, invoiceId);

      const warehouse = await this.repo.defaultWarehouseForBranch(
        client, ctx.organizationId, invoice.branch_id,
      );

      // Restore stock for every line (movement back into the ledger).
      for (const item of items) {
        if (!warehouse) break;
        const balance = await this.repo.loadProductsForUpdate(
          client, ctx.organizationId, [item.product_id], warehouse.id,
        );
        const b = balance[0];
        if (b && b.balance_id) {
          const newQty = Number(b.qty_on_hand) + Number(item.qty);
          await this.repo.setBalanceQty(client, b.balance_id, String(newQty));
          await this.repo.insertMovement(client, {
            organizationId: ctx.organizationId,
            productId: item.product_id,
            warehouseId: warehouse.id,
            movementType: 'void_restore',
            qtyDelta: String(item.qty),
            unitCost: item.unit_cost,
            refType: 'sales_invoice',
            refId: invoice.id,
            balanceAfter: String(newQty),
            performedBy: ctx.userId,
            note: `Void of ${invoice.invoice_no}: ${reason}`,
          });
        }
      }

      // Refund every original payment (out direction) with the same method.
      // Reads must use the transaction client (uncommitted data).
      const payments = await this.repo.invoicePaymentsTx(client, invoiceId);
      const todayStr = colomboToday();
      for (const p of payments.filter((x) => x.direction === 'in')) {
        await this.repo.insertPayment(client, {
          organizationId: ctx.organizationId,
          branchId: invoice.branch_id,
          customerId: invoice.customer_id ?? null,
          bankAccountId: p.bank_account_id ?? null,
          direction: 'out',
          method: p.method,
          amount: p.amount,
          reference: `Refund (void ${invoice.invoice_no})`,
          invoiceId: invoice.id,
          recordedBy: ctx.userId,
        });
        if (p.bank_account_id && (p.method === 'card' || p.method === 'bank_transfer')) {
          await insertBankTransactionTx(client, {
            organizationId: ctx.organizationId,
            bankAccountId: p.bank_account_id,
            branchId: invoice.branch_id,
            occurredOn: todayStr,
            direction: 'out',
            amount: p.amount,
            description: `Void refund for ${invoice.invoice_no}`,
            reference: invoice.invoice_no,
            sourceType: 'sale',
            sourceId: invoice.id,
            recordedBy: ctx.userId,
          });
        }
      }

      await this.repo.markVoided(client, invoiceId, ctx.userId, reason);
      await reverseJournalBySourceTx(client, {
        organizationId: ctx.organizationId,
        sourceType: 'sale',
        sourceId: invoice.id,
        reversalSourceType: 'sale_void',
        reason: `Void ${invoice.invoice_no}: ${reason}`,
        entryDate: todayStr,
        postedBy: ctx.userId,
      });
      return { invoiceNo: invoice.invoice_no };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'sales.invoice_voided', entityType: 'sales_invoice', entityId: invoiceId,
      requestId, ip, after: { reason, invoiceNo: result.invoiceNo },
    });
    return { voided: true, invoiceNo: result.invoiceNo };
  }

  // ---------------------------------------------------------------------
  // POST /sales/:id/returns — partial/full returns with restock + refund
  // ---------------------------------------------------------------------
  async returnItems({ auth, invoiceId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const invoice = await this.repo.loadInvoiceForUpdate(client, ctx.organizationId, invoiceId);
      if (!invoice) throw notFound('Invoice not found');
      if (invoice.status !== 'completed') {
        throw domainError(409, 'CONFLICT', 'Only completed invoices can be returned');
      }
      const items = await this.repo.invoiceItemsForUpdate(client, invoiceId);
      const itemByProduct = new Map(items.map((i) => [i.product_id, i]));

      const warehouse = await this.repo.defaultWarehouseForBranch(
        client, ctx.organizationId, invoice.branch_id,
      );

      let refundTotal = '0.00';
      const returnLines = [];
      for (const line of input.items) {
        const item = itemByProduct.get(line.productId);
        if (!item) {
          throw validationFailed([{ path: 'items', message: 'Product is not on this invoice' }]);
        }
        const returnable = Number(item.qty) - Number(item.returned_qty);
        if (Number(line.qty) <= 0 || Number(line.qty) > returnable) {
          throw domainError(422, 'RETURN_QTY_EXCEEDED',
            `Returnable quantity for ${item.product_name} is ${returnable}`,
            [{ product: item.product_name, returnable: String(returnable) }]);
        }
        // Refund at the net unit price the customer actually paid.
        const gross = multiplyQtyPrice(line.qty, item.unit_price);
        const lineDiscount = applyPercent(gross, item.discount_pct);
        const lineNet = subtractMoney(gross, lineDiscount);
        refundTotal = addMoney(refundTotal, lineNet);
        returnLines.push({ item, qty: line.qty, lineNet });
      }

      const returnNo = await this.repo.nextDocumentNo(
        client, ctx.organizationId, invoice.branch_id, 'return', 'RET-',
      );
      const salesReturn = await this.repo.insertReturn(client, {
        organizationId: ctx.organizationId,
        branchId: invoice.branch_id,
        returnNo,
        invoiceId,
        reason: input.reason,
        restock: input.restock,
        refundMethod: input.refundMethod,
        refundAmount: refundTotal,
        receivedBy: ctx.userId,
      });

      let restockedCost4 = '0.0000';
      for (const line of returnLines) {
        await this.repo.insertReturnItem(client, {
          organizationId: ctx.organizationId,
          returnId: salesReturn.id,
          productId: line.item.product_id,
          productName: line.item.product_name,
          qty: line.qty,
          unitPrice: line.item.unit_price,
          lineTotal: line.lineNet,
          restocked: input.restock,
        });
        await this.repo.addReturnedQty(client, line.item.id, line.qty);

        if (input.restock) {
          restockedCost4 = addCost(restockedCost4, multiplyQtyCost(line.qty, line.item.unit_cost));
        }

        if (input.restock && warehouse) {
          const balance = await this.repo.loadProductsForUpdate(
            client, ctx.organizationId, [line.item.product_id], warehouse.id,
          );
          const b = balance[0];
          if (b && b.balance_id) {
            const newQty = Number(b.qty_on_hand) + Number(line.qty);
            await this.repo.setBalanceQty(client, b.balance_id, String(newQty));
            await this.repo.insertMovement(client, {
              organizationId: ctx.organizationId,
              productId: line.item.product_id,
              warehouseId: warehouse.id,
              movementType: 'return_in',
              qtyDelta: line.qty,
              unitCost: line.item.unit_cost,
              refType: 'sales_return',
              refId: salesReturn.id,
              balanceAfter: String(newQty),
              performedBy: ctx.userId,
              note: `Return ${returnNo} of ${invoice.invoice_no}`,
            });
          }
        }
      }

      // Refund payment (out). Credit sales reduce the outstanding balance instead.
      const todayStr = colomboToday();
      const isBankRefund = input.refundMethod === 'card' || input.refundMethod === 'bank_transfer';
      const defaultBank = isBankRefund ? await resolveBankAccountTx(client, ctx.organizationId) : null;

      if (input.refundMethod === 'credit_note' && Number(invoice.due_amount) > 0) {
        const newDue = subtractMoney(invoice.due_amount, refundTotal);
        await this.repo.updateInvoiceTotals(client, invoiceId, {
          paidAmount: invoice.paid_amount,
          dueAmount: Number(newDue) < 0 ? '0.00' : newDue,
        });
      } else {
        await this.repo.insertPayment(client, {
          organizationId: ctx.organizationId,
          branchId: invoice.branch_id,
          customerId: invoice.customer_id ?? null,
          bankAccountId: defaultBank?.id ?? null,
          direction: 'out',
          method: input.refundMethod === 'credit_note' ? 'credit' : input.refundMethod,
          amount: refundTotal,
          reference: `Refund ${returnNo}`,
          invoiceId,
          returnId: salesReturn.id,
          recordedBy: ctx.userId,
        });
        if (defaultBank) {
          await insertBankTransactionTx(client, {
            organizationId: ctx.organizationId,
            bankAccountId: defaultBank.id,
            branchId: invoice.branch_id,
            occurredOn: todayStr,
            direction: 'out',
            amount: refundTotal,
            description: `Return refund ${returnNo} (${invoice.invoice_no})`,
            reference: returnNo,
            sourceType: 'sale',
            sourceId: salesReturn.id,
            recordedBy: ctx.userId,
          });
        }
      }

      // Journal entry for sales return + restocked COGS reversal.
      const retJournalLines = [
        { systemKey: 'sales_returns', debit: refundTotal, credit: '0.00' },
      ];
      if (input.refundMethod === 'credit_note') {
        retJournalLines.push({
          systemKey: 'accounts_receivable',
          debit: '0.00',
          credit: refundTotal,
          customerId: invoice.customer_id ?? null,
        });
      } else if (isBankRefund) {
        retJournalLines.push(
          defaultBank?.account_id
            ? { accountId: defaultBank.account_id, debit: '0.00', credit: refundTotal }
            : { systemKey: 'bank_default', debit: '0.00', credit: refundTotal },
        );
      } else {
        retJournalLines.push({ systemKey: 'cash_on_hand', debit: '0.00', credit: refundTotal });
      }
      const restockCost2 = roundCostToMoney2(restockedCost4);
      if (compareMoney(restockCost2, '0.00') > 0) {
        retJournalLines.push({ systemKey: 'inventory', debit: restockCost2, credit: '0.00' });
        retJournalLines.push({ systemKey: 'cogs', debit: '0.00', credit: restockCost2 });
      }
      await postJournalEntryTx(client, {
        organizationId: ctx.organizationId,
        branchId: invoice.branch_id,
        entryDate: todayStr,
        memo: `Sales return ${returnNo} against ${invoice.invoice_no}`,
        sourceType: 'sale_return',
        sourceId: salesReturn.id,
        postedBy: ctx.userId,
        lines: retJournalLines,
      });

      return { returnNo, refundTotal };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'sales.return_created', entityType: 'sales_return',
      entityId: invoiceId, requestId, ip,
      after: { returnNo: result.returnNo, refund: result.refundTotal, reason: input.reason },
    });
    return { returned: true, returnNo: result.returnNo, refundTotal: result.refundTotal };
  }
}

function validationErrorCreditCustomer() {
  return validationFailed([{ path: 'payments', message: 'Credit sales require a registered customer (not walk-in)' }]);
}
