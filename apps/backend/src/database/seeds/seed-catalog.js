#!/usr/bin/env node
/**
 * Phase 2 development seed — hardware catalog for W L PERERA HARDWARE STORES.
 *
 * Realistic Sri Lankan hardware products with LKR prices, units, brands,
 * categories, opening stock (PDR warehouse) and starter customers.
 * Idempotent: catalog rows use ON CONFLICT DO NOTHING; opening stock only
 * seeds when the product has no prior movements (no double-stocking).
 */
import { getConfig } from '../../config/env.js';
import { getPool, closePool } from '../pool.js';

const ORG_SLUG = 'wl-perera';

const UNITS = [
  { name: 'Piece', abbr: 'pc', kind: 'piece', decimals: 0 },
  { name: 'Bag', abbr: 'bag', kind: 'count', decimals: 0 },
  { name: 'Kilogram', abbr: 'kg', kind: 'mass', decimals: 2 },
  { name: 'Tonne', abbr: 't', kind: 'mass', decimals: 3 },
  { name: 'Foot', abbr: 'ft', kind: 'length', decimals: 2 },
  { name: 'Metre', abbr: 'm', kind: 'length', decimals: 2 },
  { name: 'Litre', abbr: 'L', kind: 'volume', decimals: 2 },
  { name: 'Cube', abbr: 'cube', kind: 'volume', decimals: 2 },
  { name: 'Roll', abbr: 'roll', kind: 'count', decimals: 0 },
  { name: 'Box', abbr: 'box', kind: 'count', decimals: 0 },
  { name: 'Bundle', abbr: 'bdl', kind: 'count', decimals: 0 },
];

const BRANDS = ['Lanwa', 'INSEE', 'Samson', 'National', 'Tokyo', 'Kelani', 'Bosch', 'Makita', 'Local'];

const CATEGORIES = [
  'Cement', 'Sand & Aggregates', 'Bricks & Blocks', 'PVC Pipes & Fittings',
  'Paints', 'Electrical', 'Plumbing', 'Roofing Materials', 'Hand Tools',
  'Power Tools', 'Steel & Reinforcement', 'Hardware Accessories',
];

/**
 * sku, name, category, brand, unit, purchase, landed, retail, wholesale,
 * contractor, minSell, minStock, reorderQty, stockQty (PDR opening)
 */
const PRODUCTS = [
  ['CEM-50-LANWA', 'Lanwa Portland Cement 50kg', 'Cement', 'Lanwa', 'bag', '1290', '1310', '1450', '1390', '1420', '1350', '50', '100', '220'],
  ['CEM-50-INSEE', 'INSEE Portland Cement 50kg', 'Cement', 'INSEE', 'bag', '1330', '1350', '1500', '1440', '1470', '1400', '40', '80', '160'],
  ['CEM-50-SAMSON', 'Samson Portland Cement 50kg', 'Cement', 'Samson', 'bag', '1250', '1270', '1410', '1350', '1380', '1310', '30', '60', '140'],
  ['SAND-RIVER', 'River Sand', 'Sand & Aggregates', 'Local', 'cube', '18000', '18500', '22000', '21000', '21500', '20000', '10', '20', '35'],
  ['METAL-34', 'Metal Aggregate 3/4"', 'Sand & Aggregates', 'Local', 'cube', '9500', '9800', '12000', '11400', '11700', '11000', '8', '15', '28'],
  ['METAL-12', 'Metal Aggregate 1/2"', 'Sand & Aggregates', 'Local', 'cube', '9800', '10100', '12400', '11800', '12100', '11400', '8', '15', '22'],
  ['ABC-RUNNER', 'Aggregate Base Course (Runner)', 'Sand & Aggregates', 'Local', 'cube', '7800', '8000', '9800', '9300', '9500', '9000', '5', '10', '15'],
  ['BRICK-RED', 'Red Brick', 'Bricks & Blocks', 'Local', 'pc', '14', '14.5', '18', '16.5', '17', '15.5', '2000', '5000', '9000'],
  ['BLOCK-4', 'Cement Block 4"', 'Bricks & Blocks', 'Local', 'pc', '52', '54', '68', '62', '64', '58', '500', '1500', '2400'],
  ['BLOCK-6', 'Cement Block 6"', 'Bricks & Blocks', 'Local', 'pc', '68', '70', '88', '81', '84', '76', '400', '1000', '1800'],
  ['BLOCK-9', 'Cement Block 9"', 'Bricks & Blocks', 'Local', 'pc', '95', '97', '120', '112', '115', '105', '300', '800', '1200'],
  ['PVC-P12-10', 'PVC Pipe 1/2" 10ft', 'PVC Pipes & Fittings', 'National', 'pc', '780', '790', '950', '890', '920', '860', '100', '250', '480'],
  ['PVC-P34-10', 'PVC Pipe 3/4" 10ft', 'PVC Pipes & Fittings', 'National', 'pc', '1180', '1195', '1450', '1360', '1400', '1300', '80', '200', '360'],
  ['PVC-P1-10', 'PVC Pipe 1" 10ft', 'PVC Pipes & Fittings', 'National', 'pc', '1750', '1770', '2150', '2020', '2080', '1950', '60', '150', '240'],
  ['PVC-P2-10', 'PVC Pipe 2" 10ft', 'PVC Pipes & Fittings', 'National', 'pc', '3550', '3590', '4300', '4050', '4150', '3900', '40', '100', '150'],
  ['PVC-ELB34', 'PVC Elbow 3/4"', 'PVC Pipes & Fittings', 'National', 'pc', '95', '97', '140', '125', '130', '115', '300', '800', '1200'],
  ['PVC-TEE34', 'PVC Tee 3/4"', 'PVC Pipes & Fittings', 'National', 'pc', '110', '112', '165', '148', '155', '135', '250', '600', '900'],
  ['PVC-SOL250', 'PVC Solvent Cement 250ml', 'PVC Pipes & Fittings', 'National', 'pc', '480', '490', '680', '610', '640', '580', '60', '150', '280'],
  ['PAINT-EMUL-4L', 'Interior Emulsion Paint 4L', 'Paints', 'Tokyo', 'pc', '5900', '6000', '7500', '7100', '7300', '6900', '25', '60', '110'],
  ['PAINT-EMUL-1L', 'Interior Emulsion Paint 1L', 'Paints', 'Tokyo', 'pc', '1650', '1680', '2100', '1980', '2040', '1900', '40', '100', '180'],
  ['PAINT-ENAM-1L', 'Enamel Paint 1L', 'Paints', 'Tokyo', 'pc', '1750', '1780', '2250', '2120', '2180', '2020', '30', '80', '140'],
  ['PAINT-PRIMER-4L', 'Wall Primer 4L', 'Paints', 'Tokyo', 'pc', '4300', '4370', '5600', '5250', '5400', '5100', '15', '40', '70'],
  ['PUTTY-1KG', 'Wall Putty 1kg', 'Paints', 'Local', 'pc', '320', '330', '450', '400', '420', '385', '80', '200', '420'],
  ['WIRE-15-100', 'Twin Wire 1.5mm x 100m', 'Electrical', 'Kelani', 'roll', '9800', '9950', '12500', '11700', '12100', '11200', '30', '80', '120'],
  ['WIRE-25-100', 'Twin Wire 2.5mm x 100m', 'Electrical', 'Kelani', 'roll', '14800', '15000', '18500', '17400', '17900', '16800', '20', '50', '80'],
  ['SW-SINGLE', 'Single Light Switch', 'Electrical', 'Local', 'pc', '240', '245', '380', '330', '350', '310', '150', '400', '700'],
  ['SW-2GANG', '2-Gang Light Switch', 'Electrical', 'Local', 'pc', '380', '388', '590', '510', '540', '480', '100', '300', '420'],
  ['HOLDER-CEIL', 'Ceiling Lamp Holder', 'Electrical', 'Local', 'pc', '180', '184', '320', '270', '290', '255', '120', '350', '560'],
  ['LED-9W', 'LED Bulb 9W', 'Electrical', 'Local', 'pc', '340', '347', '480', '430', '450', '410', '200', '500', '850'],
  ['LED-12W', 'LED Bulb 12W', 'Electrical', 'Local', 'pc', '430', '438', '620', '555', '580', '520', '150', '400', '620'],
  ['MCB-32A', 'MCB 32A Single Pole', 'Electrical', 'Local', 'pc', '780', '792', '1150', '1020', '1070', '980', '60', '150', '240'],
  ['TAP-BASIN', 'Basin Tap', 'Plumbing', 'Local', 'pc', '1250', '1270', '1750', '1580', '1650', '1500', '40', '100', '160'],
  ['TAP-GARDEN', 'Garden Tap 3/4"', 'Plumbing', 'Local', 'pc', '980', '995', '1400', '1260', '1320', '1200', '30', '80', '120'],
  ['FLEX-HOSE', 'Flexible Hose 1/2"', 'Plumbing', 'Local', 'pc', '320', '326', '520', '450', '480', '420', '80', '200', '340'],
  ['WC-PAN-SET', 'WC Pan Complete Set', 'Plumbing', 'Local', 'pc', '8500', '8600', '12500', '11400', '11900', '10800', '10', '30', '38'],
  ['ROOF-ASB-6', 'Roofing Sheet 6ft', 'Roofing Materials', 'Local', 'pc', '2150', '2180', '2650', '2480', '2560', '2380', '80', '200', '380'],
  ['ROOF-RIDGE-6', 'Ridge Cap 6ft', 'Roofing Materials', 'Local', 'pc', '1750', '1775', '2200', '2050', '2120', '1960', '40', '100', '160'],
  ['ROOF-SCREW-50', 'Roofing Screws + Caps (Box of 50)', 'Roofing Materials', 'Local', 'box', '1350', '1370', '1850', '1680', '1750', '1600', '30', '80', '120'],
  ['TOOL-HAMMER', 'Claw Hammer 450g', 'Hand Tools', 'Local', 'pc', '1550', '1570', '2200', '1980', '2080', '1900', '25', '60', '90'],
  ['TOOL-TROWEL', 'Mason Trowel 10"', 'Hand Tools', 'Local', 'pc', '880', '892', '1250', '1120', '1180', '1080', '30', '80', '110'],
  ['TOOL-SHOVEL', 'Square Mouth Shovel', 'Hand Tools', 'Local', 'pc', '2300', '2330', '3200', '2950', '3050', '2800', '15', '40', '55'],
  ['TOOL-PLIERS', 'Combination Pliers 8"', 'Hand Tools', 'Local', 'pc', '1150', '1166', '1650', '1480', '1550', '1400', '20', '50', '75'],
  ['TOOL-SCREWDRV6', 'Screwdriver Set 6pc', 'Hand Tools', 'Local', 'box', '1450', '1470', '2100', '1880', '1980', '1800', '15', '40', '60'],
  ['PT-GRINDER-45', 'Angle Grinder 4.5" 850W', 'Power Tools', 'Bosch', 'pc', '7400', '7500', '9800', '9100', '9450', '8700', '8', '20', '22'],
  ['PT-DRILL-13', 'Impact Drill 13mm', 'Power Tools', 'Makita', 'pc', '8900', '9020', '11500', '10800', '11150', '10400', '8', '20', '18'],
  ['PT-TILECUT-110', 'Tile Cutter 110mm', 'Power Tools', 'Local', 'pc', '5200', '5270', '6900', '6400', '6650', '6150', '5', '12', '14'],
  ['STEEL-T10-40', 'Tor Steel Bar 10mm x 40ft', 'Steel & Reinforcement', 'Lanwa', 'pc', '8200', '8310', '9800', '9200', '9500', '8900', '40', '100', '150'],
  ['STEEL-T12-40', 'Tor Steel Bar 12mm x 40ft', 'Steel & Reinforcement', 'Lanwa', 'pc', '11800', '11960', '14200', '13300', '13750', '12800', '35', '90', '120'],
  ['MESH-BRC-A6', 'BRC Mesh A6 Sheet', 'Steel & Reinforcement', 'Local', 'pc', '4900', '4970', '6200', '5750', '5970', '5580', '25', '60', '80'],
  ['NAIL-2IN', 'Wire Nails 2" (per kg)', 'Hardware Accessories', 'Local', 'kg', '340', '345', '480', '430', '450', '410', '100', '300', '420'],
  ['NAIL-3IN', 'Wire Nails 3" (per kg)', 'Hardware Accessories', 'Local', 'kg', '340', '345', '480', '430', '450', '410', '80', '200', '350'],
  ['HINGE-3IN', 'Butt Hinge 3" (pair)', 'Hardware Accessories', 'Local', 'pc', '260', '264', '420', '360', '385', '330', '60', '150', '240'],
  ['LOCK-MORTICE', 'Mortice Door Lock', 'Hardware Accessories', 'Local', 'pc', '3200', '3244', '4200', '3900', '4050', '3700', '20', '50', '60'],
  ['SANDPAPER-10', 'Sandpaper 10" Sheet', 'Hardware Accessories', 'Local', 'pc', '65', '66', '120', '95', '105', '85', '200', '500', '800'],
];

const CUSTOMERS = [
  { code: 'WALKIN', type: 'walk_in', name: 'Walk-in Customer', phone: null, priceKind: 'retail', creditLimit: '0', creditDays: 0 },
  { code: 'CU-0002', type: 'contractor', name: 'Sunrise Construction (Pvt) Ltd', phone: '0773091234', priceKind: 'contractor', creditLimit: '250000', creditDays: 30 },
  { code: 'CU-0003', type: 'plumber', name: 'Kasun Perera', phone: '0714567890', priceKind: 'wholesale', creditLimit: '30000', creditDays: 14 },
  { code: 'CU-0004', type: 'painter', name: 'Ruwan Silva', phone: '0769876543', priceKind: 'retail', creditLimit: '15000', creditDays: 7 },
];

const SUPPLIERS = [
  { code: 'SUP-0001', name: 'Lanwa Cement Distributors (Pvt) Ltd', phone: '0112345670', email: 'sales@lanwadist.lk', paymentTerms: '30-day credit from invoice date', creditDays: 30 },
  { code: 'SUP-0002', name: 'National PVC & Fittings (Pvt) Ltd', phone: '0114567890', email: 'orders@nationalpvc.lk', paymentTerms: '21-day credit, 2% discount on early settlement', creditDays: 21 },
  { code: 'SUP-0003', name: 'Kelani Cables (Pvt) Ltd', phone: '0115678901', email: 'dealer@kelanicables.lk', paymentTerms: 'Cash on delivery', creditDays: 0 },
  { code: 'SUP-0004', name: 'Tokyo Paints Lanka', phone: '0116789012', email: 'trade@tokyopaints.lk', paymentTerms: '45-day credit for dealers', creditDays: 45 },
  { code: 'SUP-0005', name: 'Panadura Hardware Wholesale', phone: '0382233445', email: null, paymentTerms: '14-day credit', creditDays: 14 },
];

async function seed() {
  const config = getConfig(true);
  if (config.isProduction) {
    console.error('Refusing to seed: NODE_ENV=production.');
    process.exit(1);
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const orgRes = await client.query(
      `SELECT id FROM organizations WHERE lower(slug) = lower($1)`,
      [ORG_SLUG],
    );
    if (!orgRes.rows[0]) {
      throw new Error(`Organization '${ORG_SLUG}' not found — run the phase 1 seed first.`);
    }
    const orgId = orgRes.rows[0].id;
    await client.query(`SELECT set_config('app.current_tenant', $1, true)`, [orgId]);

    // ---- units ----
    const unitIdByAbbr = new Map();
    for (const u of UNITS) {
      const res = await client.query(
        `INSERT INTO units (organization_id, name, abbreviation, kind, decimals)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (organization_id, abbreviation) DO UPDATE SET name = EXCLUDED.name
         RETURNING id, abbreviation`,
        [orgId, u.name, u.abbr, u.kind, u.decimals],
      );
      unitIdByAbbr.set(res.rows[0].abbreviation, res.rows[0].id);
    }
    console.log(`units: ${unitIdByAbbr.size}`);

    // ---- brands & categories ----
    const brandIdByName = new Map();
    for (const b of BRANDS) {
      const res = await client.query(
        `INSERT INTO brands (organization_id, name) VALUES ($1, $2)
         ON CONFLICT (organization_id, name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [orgId, b],
      );
      brandIdByName.set(b, res.rows[0].id);
    }
    const categoryIdByName = new Map();
    for (const c of CATEGORIES) {
      const res = await client.query(
        `INSERT INTO categories (organization_id, name) VALUES ($1, $2)
         ON CONFLICT (organization_id, name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [orgId, c],
      );
      categoryIdByName.set(c, res.rows[0].id);
    }
    console.log(`brands: ${brandIdByName.size}, categories: ${categoryIdByName.size}`);

    // ---- warehouses (PDR main for opening stock) ----
    const whRes = await client.query(
      `SELECT w.id FROM warehouses w JOIN branches b ON b.id = w.branch_id
        WHERE w.organization_id = $1 AND b.code = 'PDR' LIMIT 1`,
      [orgId],
    );
    const warehouseId = whRes.rows[0]?.id;
    if (!warehouseId) throw new Error('PDR warehouse not found — run phase 1 seed first.');

    const ownerRes = await client.query(
      `SELECT id FROM users WHERE organization_id = $1 AND lower(email) = lower($2)`,
      [orgId, 'owner@wlperera.lk'],
    );
    const ownerId = ownerRes.rows[0]?.id ?? null;

    // ---- products + price history + opening stock ----
    // One batched query: which products already have movements?
    const movedRes = await client.query(
      `SELECT DISTINCT product_id FROM stock_movements WHERE organization_id = $1`,
      [orgId],
    );
    const alreadyMoved = new Set(movedRes.rows.map((r) => r.product_id));

    let newProducts = 0;
    let stocked = 0;
    let seqBarcode = 8880000000010;
    for (const p of PRODUCTS) {
      const [sku, name, category, brand, unitAbbr, purchase, landed, retail,
        wholesale, contractor, minSell, minStock, reorder, stockQty] = p;
      const barcode = String(seqBarcode);
      seqBarcode += 7;

      const existing = await client.query(
        `SELECT id FROM products WHERE organization_id = $1 AND sku = $2`,
        [orgId, sku],
      );

      let productId;
      if (existing.rows[0]) {
        productId = existing.rows[0].id;
      } else {
        const res = await client.query(
          `INSERT INTO products
             (organization_id, category_id, brand_id, unit_id, sku, barcode, name,
              purchase_price, landed_cost, retail_price, wholesale_price, contractor_price,
              min_sell_price, min_stock_level, reorder_qty)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           RETURNING id`,
          [orgId, categoryIdByName.get(category), brandIdByName.get(brand),
            unitIdByAbbr.get(unitAbbr), sku, barcode, name,
            purchase, landed, retail, wholesale, contractor, minSell, minStock, reorder],
        );
        productId = res.rows[0].id;
        newProducts++;

        // Price history baseline.
        for (const [kind, price] of [
          ['purchase', purchase], ['landed', landed], ['retail', retail],
          ['wholesale', wholesale], ['contractor', contractor],
        ]) {
          await client.query(
            `INSERT INTO product_prices (organization_id, product_id, price_kind, price)
             VALUES ($1, $2, $3, $4)`,
            [orgId, productId, kind, price],
          );
        }
      }

      // Opening stock — only if this product has never moved.
      if (!alreadyMoved.has(productId)) {
        await client.query(
          `INSERT INTO inventory_balances
             (organization_id, warehouse_id, product_id, qty_on_hand, avg_cost)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (warehouse_id, product_id)
             DO UPDATE SET qty_on_hand = EXCLUDED.qty_on_hand, avg_cost = EXCLUDED.avg_cost`,
          [orgId, warehouseId, productId, stockQty, landed],
        );
        await client.query(
          `INSERT INTO stock_movements
             (organization_id, product_id, warehouse_id, movement_type, qty_delta,
              unit_cost, ref_type, balance_after, performed_by, note)
           VALUES ($1, $2, $3, 'grn', $4, $5, 'opening_stock', $6, $7, 'Opening stock (seed)')`,
          [orgId, productId, warehouseId, stockQty, landed, stockQty, ownerId],
        );
        stocked++;
      }
    }
    console.log(`products: ${newProducts} new (total ${PRODUCTS.length}), opening stock applied to ${stocked}`);

    // ---- customers ----
    for (const c of CUSTOMERS) {
      await client.query(
        `INSERT INTO customers
           (organization_id, code, customer_type, name, phone, price_kind,
            credit_limit, credit_days, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (organization_id, code) DO UPDATE SET
           name = EXCLUDED.name, phone = EXCLUDED.phone,
           price_kind = EXCLUDED.price_kind, credit_limit = EXCLUDED.credit_limit`,
        [orgId, c.code, c.type, c.name, c.phone, c.priceKind, c.creditLimit, c.creditDays,
          c.type === 'walk_in' ? 'Default counter customer' : null],
      );
    }
    console.log(`customers: ${CUSTOMERS.length}`);

    // ---- suppliers (with credit periods) ----
    for (const s of SUPPLIERS) {
      await client.query(
        `INSERT INTO suppliers
           (organization_id, code, name, phone, email, payment_terms, credit_days)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (organization_id, code) DO UPDATE SET
           name = EXCLUDED.name, phone = EXCLUDED.phone, email = EXCLUDED.email,
           payment_terms = EXCLUDED.payment_terms, credit_days = EXCLUDED.credit_days`,
        [orgId, s.code, s.name, s.phone, s.email, s.paymentTerms, s.creditDays],
      );
    }
    console.log(`suppliers: ${SUPPLIERS.length}`);

    // ---- document sequences for every branch ----
    await client.query(
      `INSERT INTO document_sequences (organization_id, branch_id, kind)
       SELECT $1, b.id, k.kind
         FROM branches b
         CROSS JOIN (VALUES ('invoice'), ('return'), ('customer')) AS k(kind)
        WHERE b.organization_id = $1
       ON CONFLICT DO NOTHING`,
      [orgId],
    );

    await client.query('COMMIT');
    console.log('catalog seed complete');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

seed()
  .then(() => closePool())
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('catalog seed failed:', err.message);
    process.exit(1);
  });
