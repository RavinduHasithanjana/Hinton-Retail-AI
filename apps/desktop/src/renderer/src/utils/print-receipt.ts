import { formatMoney } from '@hinton/shared-utils';

export interface PrintableInvoice {
  invoiceNo: string;
  createdAt: string;
  customerName?: string | null;
  cashierName?: string | null;
  subtotal: string;
  itemDiscountTotal?: string;
  invoiceDiscount?: string;
  deliveryCharge?: string;
  taxTotal?: string;
  total: string;
  paidAmount?: string;
  dueAmount?: string;
  items: Array<{
    productName: string;
    sku?: string;
    qty: string;
    unit?: string;
    unitPrice?: string;
    discountPct?: string;
    lineTotal: string;
  }>;
  payments: Array<{ method: string; amount: string; direction?: string }>;
}

export interface PrintableOrg {
  name?: string;
  legalName?: string | null;
  address?: string | null;
  phone?: string | null;
  taxNumber?: string | null;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Prints an invoice in either 80mm thermal receipt format or A4 formal tax
 * invoice format via an isolated hidden iframe (works cleanly in Electron
 * without printing the sidebar or losing focus).
 */
export function printInvoice(
  invoice: PrintableInvoice,
  org: PrintableOrg | undefined,
  format: 'thermal80' | 'a4',
): void {
  const dateStr = new Date(invoice.createdAt).toLocaleString('en-GB', {
    timeZone: 'Asia/Colombo',
  });
  const orgName = escapeHtml(org?.name ?? 'Hinton Retail');
  const orgAddr = escapeHtml(org?.address ?? '');
  const orgPhone = escapeHtml(org?.phone ?? '');
  const orgTax = escapeHtml(org?.taxNumber ?? '');
  const cust = escapeHtml(invoice.customerName ?? 'Walk-in Customer');

  const html =
    format === 'thermal80'
      ? `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(invoice.invoiceNo)}</title>
<style>
  @page { size: 80mm auto; margin: 2mm; }
  body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #000; width: 74mm; margin: 0 auto; }
  .c { text-align: center; } .r { text-align: right; } .b { font-weight: 700; }
  hr { border: 0; border-top: 1px dashed #000; margin: 6px 0; }
  table { width: 100%; border-collapse: collapse; }
  td { padding: 2px 0; vertical-align: top; }
</style></head><body>
  <div class="c b" style="font-size:13px">${orgName}</div>
  ${orgAddr ? `<div class="c">${orgAddr}</div>` : ''}
  ${orgPhone ? `<div class="c">Tel: ${orgPhone}</div>` : ''}
  ${orgTax ? `<div class="c">Tax/SVAT: ${orgTax}</div>` : ''}
  <hr>
  <div>Invoice: <span class="b">${escapeHtml(invoice.invoiceNo)}</span></div>
  <div>Date: ${escapeHtml(dateStr)}</div>
  <div>Customer: ${cust}</div>
  <hr>
  <table>
    ${invoice.items
      .map(
        (i) => `<tr>
          <td>${escapeHtml(i.productName)}<br><span style="font-size:10px">${escapeHtml(i.qty)} ${escapeHtml(i.unit ?? '')}${i.unitPrice ? ` × ${escapeHtml(i.unitPrice)}` : ''}</span></td>
          <td class="r">${escapeHtml(i.lineTotal)}</td>
        </tr>`,
      )
      .join('')}
  </table>
  <hr>
  <table>
    <tr><td>Subtotal</td><td class="r">${escapeHtml(invoice.subtotal)}</td></tr>
    ${Number(invoice.itemDiscountTotal ?? 0) > 0 ? `<tr><td>Item discounts</td><td class="r">-${escapeHtml(invoice.itemDiscountTotal!)}</td></tr>` : ''}
    ${Number(invoice.invoiceDiscount ?? 0) > 0 ? `<tr><td>Invoice discount</td><td class="r">-${escapeHtml(invoice.invoiceDiscount!)}</td></tr>` : ''}
    ${Number(invoice.taxTotal ?? 0) > 0 ? `<tr><td>Tax</td><td class="r">${escapeHtml(invoice.taxTotal!)}</td></tr>` : ''}
    <tr class="b" style="font-size:13px"><td>TOTAL</td><td class="r">${escapeHtml(formatMoney(invoice.total))}</td></tr>
    ${invoice.payments
      .filter((p) => p.direction !== 'out')
      .map((p) => `<tr><td style="text-transform:capitalize">${escapeHtml(p.method.replace('_', ' '))}</td><td class="r">${escapeHtml(p.amount)}</td></tr>`)
      .join('')}
    ${Number(invoice.dueAmount ?? 0) > 0 ? `<tr class="b"><td>Balance due (Credit)</td><td class="r">${escapeHtml(formatMoney(invoice.dueAmount!))}</td></tr>` : ''}
  </table>
  <hr>
  <div class="c">Thank you for your business!</div>
</body></html>`
      : `<!doctype html><html><head><meta charset="utf-8"><title>Invoice ${escapeHtml(invoice.invoiceNo)}</title>
<style>
  @page { size: A4; margin: 16mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 12px; color: #111; margin: 0; }
  .head { display: flex; justify-content: space-between; border-bottom: 2px solid #111; padding-bottom: 12px; margin-bottom: 16px; }
  .title { font-size: 20px; font-weight: 700; }
  .muted { color: #555; font-size: 11px; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; }
  th, td { border-bottom: 1px solid #ddd; padding: 7px 6px; text-align: left; }
  th { background: #f5f5f5; font-size: 11px; text-transform: uppercase; }
  .r { text-align: right; } .b { font-weight: 700; }
  .totals { width: 280px; margin-left: auto; margin-top: 16px; }
  .totals td { border: 0; padding: 4px 6px; }
  .sigs { display: flex; justify-content: space-between; margin-top: 48px; }
  .sig { width: 200px; border-top: 1px solid #444; padding-top: 6px; text-align: center; font-size: 11px; color: #555; }
</style></head><body>
  <div class="head">
    <div>
      <div class="title">${orgName}</div>
      ${orgAddr ? `<div class="muted">${orgAddr}</div>` : ''}
      ${orgPhone ? `<div class="muted">Tel: ${orgPhone}</div>` : ''}
      ${orgTax ? `<div class="muted">Tax / SVAT No: ${orgTax}</div>` : ''}
    </div>
    <div style="text-align:right">
      <div style="font-size:16px;font-weight:700">TAX INVOICE</div>
      <div class="b">${escapeHtml(invoice.invoiceNo)}</div>
      <div class="muted">${escapeHtml(dateStr)}</div>
    </div>
  </div>
  <div><strong>Bill To:</strong> ${cust}</div>
  <table>
    <thead>
      <tr>
        <th>#</th>
        <th>Description</th>
        <th class="r">Qty</th>
        <th class="r">Unit Price</th>
        <th class="r">Disc %</th>
        <th class="r">Line Total (LKR)</th>
      </tr>
    </thead>
    <tbody>
      ${invoice.items
        .map(
          (i, idx) => `<tr>
            <td>${idx + 1}</td>
            <td>${escapeHtml(i.productName)}${i.sku ? ` <span class="muted">(${escapeHtml(i.sku)})</span>` : ''}</td>
            <td class="r">${escapeHtml(i.qty)} ${escapeHtml(i.unit ?? '')}</td>
            <td class="r">${escapeHtml(i.unitPrice ?? '—')}</td>
            <td class="r">${escapeHtml(i.discountPct ?? '0')}%</td>
            <td class="r">${escapeHtml(i.lineTotal)}</td>
          </tr>`,
        )
        .join('')}
    </tbody>
  </table>
  <table class="totals">
    <tr><td>Subtotal</td><td class="r">${escapeHtml(formatMoney(invoice.subtotal))}</td></tr>
    ${Number(invoice.itemDiscountTotal ?? 0) > 0 ? `<tr><td>Item discounts</td><td class="r">−${escapeHtml(formatMoney(invoice.itemDiscountTotal!))}</td></tr>` : ''}
    ${Number(invoice.invoiceDiscount ?? 0) > 0 ? `<tr><td>Invoice discount</td><td class="r">−${escapeHtml(formatMoney(invoice.invoiceDiscount!))}</td></tr>` : ''}
    ${Number(invoice.taxTotal ?? 0) > 0 ? `<tr><td>Tax</td><td class="r">${escapeHtml(formatMoney(invoice.taxTotal!))}</td></tr>` : ''}
    <tr class="b" style="border-top:2px solid #111;font-size:14px"><td>Total</td><td class="r">${escapeHtml(formatMoney(invoice.total))}</td></tr>
    ${invoice.payments
      .filter((p) => p.direction !== 'out')
      .map((p) => `<tr><td style="text-transform:capitalize">Paid (${escapeHtml(p.method.replace('_', ' '))})</td><td class="r">${escapeHtml(formatMoney(p.amount))}</td></tr>`)
      .join('')}
    ${Number(invoice.dueAmount ?? 0) > 0 ? `<tr class="b"><td>Balance Due</td><td class="r">${escapeHtml(formatMoney(invoice.dueAmount!))}</td></tr>` : ''}
  </table>
  <div class="sigs">
    <div class="sig">Customer Signature</div>
    <div class="sig">Authorized Signature (${orgName})</div>
  </div>
</body></html>`;

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  document.body.appendChild(iframe);
  const doc = iframe.contentWindow?.document;
  if (!doc) {
    document.body.removeChild(iframe);
    return;
  }
  doc.open();
  doc.write(html);
  doc.close();
  iframe.onload = () => {
    iframe.contentWindow?.focus();
    iframe.contentWindow?.print();
    setTimeout(() => {
      if (iframe.parentNode) document.body.removeChild(iframe);
    }, 1500);
  };
}
