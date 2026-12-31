# Hardware Bench-Test Checklist — Hinton Retail POS (Phase 7)

Bench-test every physical device against the pilot counter BEFORE go-live.
Spec target: the shop's POS hardware (scanners, thermal printers, cash
drawers) on a 1366×768 terminal over the real WAN link.

## Test station requirements

- [ ] Terminal: pilot POS computer (1366×768 minimum), Windows 10/11 or macOS
- [ ] Hinton Retail installed from the **packaged installer** (not `pnpm dev`)
- [ ] Backend reachable over the shop's actual internet link
- [ ] Second screen/monitor if the shop uses a customer display

## 1. Barcode scanners (USB / keyboard-wedge)

| # | Check | Pass |
|---|---|---|
| 1 | Scan cement bag barcode → product + price appears in POS cart in < 1s | ☐ |
| 2 | Scan an **unknown** barcode → "product not found" toast (no crash, no blank) | ☐ |
| 3 | Scan while offline (Wi-Fi off) → SQLite catalog fallback finds the product and allows cash sale | ☐ |
| 4 | Rapid fire: 10 scans in 5 seconds → all 10 lines land, no duplicate/lost lines | ☐ |
| 5 | Scanner idle 30 min then scan → first scan still fast (no cold-start lag) | ☐ |

## 2. Thermal receipt printers (80mm ESC/POS via USB)

| # | Check | Pass |
|---|---|---|
| 1 | Reprint (thermal80) from Sales → Receipt: prints instantly, correct items/total | ☐ |
| 2 | Long receipt (> 20 items) prints fully — no mid-cut garbling | ☐ |
| 3 | LKR symbols (Rs) render correctly (no mojibake) | ☐ |
| 4 | Printer unplugged → app shows clear error, sale still completes | ☐ |
| 5 | Paper out mid-print → reprint works after paper loaded | ☐ |

## 3. Cash drawers (RJ11 via printer kick or USB)

| # | Check | Pass |
|---|---|---|
| 1 | Drawer opens on cash-sale completion (printer kick configured) | ☐ |
| 2 | Drawer does NOT open for credit / bank-transfer sales | ☐ |
| 3 | Shift close report matches drawer count workflow (variance captured) | ☐ |

## 4. Customer display (if used)

| # | Check | Pass |
|---|---|---|
| 1 | Mirror shows running total as items are scanned | ☐ |
| 2 | Total + payment change display on checkout | ☐ |

## 5. Screen & interaction at 1366×768

| # | Check | Pass |
|---|---|---|
| 1 | POS page: product grid, cart and totals visible without scrolling sideways | ☐ |
| 2 | Dashboard KPI cards wrap correctly (no clipped numbers) | ☐ |
| 3 | Quotations / Deliveries / CRM tables usable at 768px height | ☐ |
| 4 | Long customer/product names truncate with ellipsis (no layout break) | ☐ |
| 5 | Dark + light themes both legible on the physical screen | ☐ |

## 6. Network reality (Sri Lankan WAN)

| # | Check | Pass |
|---|---|---|
| 1 | Login over shop link < 5 s | ☐ |
| 2 | Barcode → cart < 1.5 s on the live link | ☐ |
| 3 | Pull the router mid-transaction → sale auto-queues offline, banner appears | ☐ |
| 4 | Reconnect → outbox flushes, stock reconciles, receipt status visible in Sync page | ☐ |
| 5 | Overnight power cut → app relaunches to clean login (no stuck state) | ☐ |

## 7. Print bundle

- [ ] 3 sample receipts scanned and attached to this checklist
- [ ] One credit-sale invoice (A4) printed
- [ ] One quotation PDF/export reviewed

**Bench-test verdict:** ☐ PASS — proceed to pilot ☐ FAIL — blockers:
____________________

Tested by: ____________  Date: ____________  Hardware inventory (make/model/serial): ____________
