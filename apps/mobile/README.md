# Hinton Inventory

This mobile React PWA uses the Hinton backend and the same PostgreSQL records as the desktop POS. The desktop app can stay closed. No database migration is needed for this feature.

## Run locally

From the repository root, run these commands once on a new checkout or after updating shared schemas.

```sh
pnpm install
pnpm --filter './packages/*' build
```

Start the configured API with `pnpm dev:backend` and start the mobile client in another terminal with `pnpm dev:mobile`. Open http://localhost:5174 on the Mac. The development proxy sends /api to http://127.0.0.1:4000. Set MOBILE_API_TARGET in the terminal to use a different backend for testing.

Use the organization slug and staff email and password. The app uses in-memory tokens and asks you to sign in again after reload. It needs connectivity. Never expose the Vite development server or database to the internet.

## Use on a phone

Build with `pnpm --filter @hinton/mobile build`. Serve apps/mobile/dist at the root of a dedicated HTTPS host and proxy /api/v1 to the backend on the same origin. See Caddyfile.example for a deployment template. Supply your own DNS name and trusted certificate setup. Do not expose the example development accounts publicly. Use a private network or access gateway for staff.

Visit the HTTPS address in Safari or Chrome, then choose Add to Home Screen. The installed app caches an offline notice only. Closing or refreshing the page loses unposted drafts.

## Receive goods

1. Check the branch in the header. Panadura is selected when available. The API receives stock into the first active warehouse by code for each branch.
2. Choose Receive. Use Camera or Upload for a single supplier invoice, or complete the form manually. Choose an existing supplier and use a unique invoice or delivery reference. A delivery split across multiple GRNs needs separate delivery references.
3. Read invoice with AI sends the compressed photo to the backend and configured AI provider. Hinton does not archive the image. Configure AI_API_KEY in apps/backend/.env and restart the backend to enable this. AI_MODEL must support image input and JSON output. The same key also enables the existing Hinton AI narration feature. Keep credentials out of the mobile bundle.
4. Verify the extracted information against the invoice and the actual delivery. Only unique exact names are automatically matched, ignoring case and repeated spaces. Tap a line to change the product. Check pack sizes and units. Combine duplicate products. Enter positive quantities and unit costs. This version uses up to 200 items and one photo per receipt.
5. Review and confirm. The server records the reference on the first line of GRN notes, rejects repeats for the same supplier, and posts the GRN, stock movements and accounting journal together. A scan alone never posts. Create any supplier bill separately in desktop Purchasing. If a connection drops, check History by reference before retrying.

## Manage inventory

Under Stock, search by name, SKU, or barcode. The barcode button decodes a photo locally. A barcode needs to exist on the product for lookup. Enter the actual new count and a reason to adjust inventory. A changed balance requires a fresh count. Price edits apply across branches.

Staff need inventory.read and products.read. Receiving also needs suppliers.read and purchases.write. History uses purchases.read. Counts require inventory.adjust, price edits require products.write, and purchase costs require products.cost.view.

When on-hand stock is negative, new receipts use the incoming effective cost for the resulting balance. This does not recalculate historical cost of goods sold. Review prior negative-stock sales separately during reconciliation.
