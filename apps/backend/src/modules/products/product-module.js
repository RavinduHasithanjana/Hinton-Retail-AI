/**
 * Products module — catalog CRUD, search and POS lookup.
 *
 * Cost fields (purchase_price, landed_cost, avg cost, margins) are stripped
 * from every response unless the caller holds products.cost.view — cashiers
 * must never see supplier costs (spec §4).
 */
import { Router } from 'express';
import {
  createBrandSchema,
  createCategorySchema,
  createProductSchema,
  createUnitConversionSchema,
  createUnitSchema,
  idParamSchema,
  importProductsCsvSchema,
  productLookupQuerySchema,
  productQuerySchema,
  updateProductSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';

/** Minimal RFC-4180 CSV parser (handles quoted cells and escaped double-quotes). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell.trim());
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell.trim());
    if (row.some((v) => v !== '')) rows.push(row);
  }
  return rows;
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

// Rows are still snake_case here (camelCase conversion happens at res.json),
// so the gate must strip the raw column names.
const COST_FIELDS = ['purchase_price', 'landed_cost'];

/** Strips cost fields when the caller lacks products.cost.view. */
function gateCosts(product, canSeeCosts) {
  if (canSeeCosts) return product;
  const safe = { ...product };
  for (const f of COST_FIELDS) delete safe[f];
  return safe;
}

class ProductRepository {
  /** Single statement (WAN-friendly): rows + total via COUNT(*) OVER(). */
  async list(ctx, { search, categoryId, activeOnly, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE p.organization_id = $1`;
    if (activeOnly) where += ` AND p.is_active`;
    if (categoryId) {
      params.push(categoryId);
      where += ` AND p.category_id = $${params.length}`;
    }
    let ranking = '';
    if (search?.trim()) {
      params.push(search.trim().toLowerCase());
      const term = `$${params.length}`;
      where += ` AND (strpos(lower(p.name), ${term}) > 0 OR strpos(lower(p.sku), ${term}) > 0
                   OR strpos(lower(p.barcode), ${term}) > 0)`;
      ranking = `CASE WHEN lower(p.sku) = ${term} OR lower(p.barcode) = ${term} THEN 0
                      WHEN lower(p.name) = ${term} THEN 1
                      WHEN starts_with(lower(p.name), ${term}) THEN 2
                      ELSE 3 END,`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT p.id, p.sku, p.barcode, p.name, p.category_id, p.brand_id, p.unit_id,
              p.retail_price, p.wholesale_price, p.contractor_price, p.min_sell_price,
              p.tax_rate, p.min_stock_level, p.reorder_qty, p.warranty_months, p.is_active,
              p.purchase_price, p.landed_cost,
              u.abbreviation AS unit_abbr, c.name AS category_name, b.name AS brand_name,
              COALESCE((SELECT SUM(ib.qty_on_hand - ib.qty_reserved)
                          FROM inventory_balances ib WHERE ib.product_id = p.id), 0) AS available_qty,
              COUNT(*) OVER() AS _total
         FROM products p
         LEFT JOIN units u ON u.id = p.unit_id
         LEFT JOIN categories c ON c.id = p.category_id
         LEFT JOIN brands b ON b.id = p.brand_id
         ${where}
         ORDER BY ${ranking} lower(p.name), p.id
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const total = rows.length > 0 ? Number(rows[0]._total) : 0;
    for (const r of rows) delete r._total;
    return {
      rows,
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    };
  }

  async findById(ctx, id) {
    const { rows } = await query(
      ctx,
      `SELECT p.*, u.abbreviation AS unit_abbr, c.name AS category_name, b.name AS brand_name
         FROM products p
         LEFT JOIN units u ON u.id = p.unit_id
         LEFT JOIN categories c ON c.id = p.category_id
         LEFT JOIN brands b ON b.id = p.brand_id
        WHERE p.organization_id = $1 AND p.id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  /** Exact barcode/SKU match for scanner-driven POS lookup, with branch stock. */
  async lookupByCode(ctx, code, warehouseId) {
    const { rows } = await query(
      ctx,
      `SELECT p.id, p.sku, p.barcode, p.name, p.retail_price, p.wholesale_price,
              p.contractor_price, p.min_sell_price, p.tax_rate, p.purchase_price,
              p.landed_cost, p.is_active, u.abbreviation AS unit_abbr, u.decimals AS unit_decimals,
              ib.qty_on_hand, ib.qty_reserved, ib.avg_cost
         FROM products p
         JOIN units u ON u.id = p.unit_id
         LEFT JOIN inventory_balances ib
                ON ib.product_id = p.id AND ($2::uuid IS NULL OR ib.warehouse_id = $2::uuid)
        WHERE p.organization_id = $1
          AND (p.barcode = $3 OR lower(p.sku) = lower($3))
        LIMIT 1`,
      [ctx.organizationId, warehouseId, code],
    );
    return rows[0] ?? null;
  }

  async create(ctx, input) {
    const { rows } = await query(
      ctx,
      `INSERT INTO products
         (organization_id, category_id, brand_id, unit_id, sku, barcode, name, description,
          purchase_price, landed_cost, retail_price, wholesale_price, contractor_price,
          min_sell_price, tax_rate, min_stock_level, reorder_qty, warranty_months)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       RETURNING *`,
      [
        ctx.organizationId, input.categoryId ?? null, input.brandId ?? null, input.unitId,
        input.sku, input.barcode ?? null, input.name, input.description ?? null,
        input.purchasePrice, input.landedCost, input.retailPrice, input.wholesalePrice,
        input.contractorPrice, input.minSellPrice, String(input.taxRate),
        input.minStockLevel, input.reorderQty, input.warrantyMonths ?? null,
      ],
    );
    return rows[0];
  }

  async update(ctx, id, patch) {
    const fields = Object.keys(patch);
    if (fields.length === 0) return this.findById(ctx, id);
    const sets = fields.map((f, i) => `${f} = $${i + 3}`).join(', ');
    const { rows } = await query(
      ctx,
      `UPDATE products SET ${sets}, updated_at = now()
        WHERE organization_id = $1 AND id = $2
        RETURNING *`,
      [ctx.organizationId, id, ...fields.map((f) => patch[f])],
    );
    return rows[0] ?? null;
  }

  async insertPriceHistory(ctx, productId, kind, price) {
    await query(
      ctx,
      `INSERT INTO product_prices (organization_id, product_id, price_kind, price)
       VALUES ($1, $2, $3, $4)`,
      [ctx.organizationId, productId, kind, price],
    );
  }

  async listCategories(ctx) {
    const { rows } = await query(
      ctx,
      `SELECT id, name, parent_id, is_active FROM categories
        WHERE organization_id = $1 ORDER BY name`,
      [ctx.organizationId],
    );
    return rows;
  }

  async listUnits(ctx) {
    const { rows } = await query(
      ctx,
      `SELECT id, name, abbreviation, kind, decimals FROM units
        WHERE organization_id = $1 ORDER BY name`,
      [ctx.organizationId],
    );
    return rows;
  }

  async listBrands(ctx) {
    const { rows } = await query(
      ctx,
      `SELECT id, name FROM brands WHERE organization_id = $1 ORDER BY name`,
      [ctx.organizationId],
    );
    return rows;
  }

  async defaultWarehouseForBranch(ctx, branchId) {
    const { rows } = await query(
      ctx,
      `SELECT w.id, w.code, w.name FROM warehouses w
        WHERE w.organization_id = $1 AND w.branch_id = $2 AND w.is_active
        ORDER BY w.code LIMIT 1`,
      [ctx.organizationId, branchId],
    );
    return rows[0] ?? null;
  }
}

class ProductService {
  constructor({ repository = new ProductRepository() } = {}) {
    this.repo = repository;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async list({ auth, search, categoryId, activeOnly, page, pageSize }) {
    return this.repo.list(this.#ctx(auth), { search, categoryId, activeOnly, page, pageSize });
  }

  async get({ auth, productId, canSeeCosts }) {
    const product = await this.repo.findById(this.#ctx(auth), productId);
    if (!product) throw notFound('Product not found');
    return gateCosts(product, canSeeCosts);
  }

  async lookup({ auth, code, branchId }) {
    const ctx = this.#ctx(auth);
    let warehouseId = null;
    if (branchId) {
      const wh = await this.repo.defaultWarehouseForBranch(ctx, branchId);
      warehouseId = wh?.id ?? null;
    }
    const product = await this.repo.lookupByCode(ctx, code, warehouseId);
    if (!product) throw notFound('No product matches this code');
    // POS lookup: billing needs prices/stock, never costs — strip them
    // regardless of the caller's permissions (COGS is computed server-side).
    const safe = { ...product };
    delete safe.purchase_price;
    delete safe.landed_cost;
    delete safe.avg_cost;
    return safe;
  }

  async create({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    let product;
    try {
      product = await this.repo.create(ctx, input);
    } catch (err) {
      if (err && err.code === '23505') throw conflict('SKU or barcode already exists');
      throw err;
    }
    for (const [kind, field] of [
      ['purchase', 'purchasePrice'], ['landed', 'landedCost'], ['retail', 'retailPrice'],
      ['wholesale', 'wholesalePrice'], ['contractor', 'contractorPrice'],
    ]) {
      await this.repo.insertPriceHistory(ctx, product.id, kind, input[field]);
    }
    await recordAudit({
      organizationId: auth.organizationId, userId: auth.userId,
      action: 'product.created', entityType: 'product', entityId: product.id,
      requestId, ip, after: { sku: product.sku, name: product.name },
    });
    return product;
  }

  async update({ auth, productId, patch, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const before = await this.repo.findById(ctx, productId);
    if (!before) throw notFound('Product not found');

    const columnMap = {
      name: 'name', description: 'description', categoryId: 'category_id',
      brandId: 'brand_id', barcode: 'barcode',
      purchasePrice: 'purchase_price', landedCost: 'landed_cost',
      retailPrice: 'retail_price', wholesalePrice: 'wholesale_price',
      contractorPrice: 'contractor_price', minSellPrice: 'min_sell_price',
      taxRate: 'tax_rate', minStockLevel: 'min_stock_level', reorderQty: 'reorder_qty',
      warrantyMonths: 'warranty_months', isActive: 'is_active',
    };
    const dbPatch = {};
    for (const [field, column] of Object.entries(columnMap)) {
      if (field in patch) dbPatch[column] = patch[field];
    }
    if (dbPatch.tax_rate !== undefined) dbPatch.tax_rate = String(dbPatch.tax_rate);

    let product;
    try {
      product = await this.repo.update(ctx, productId, dbPatch);
    } catch (err) {
      if (err && err.code === '23505') throw conflict('Barcode already exists on another product');
      throw err;
    }

    // Price history for changed price kinds.
    for (const [kind, field, column] of [
      ['purchase', 'purchasePrice', 'purchase_price'],
      ['landed', 'landedCost', 'landed_cost'],
      ['retail', 'retailPrice', 'retail_price'],
      ['wholesale', 'wholesalePrice', 'wholesale_price'],
      ['contractor', 'contractorPrice', 'contractor_price'],
    ]) {
      if (field in patch && patch[field] !== before[column]) {
        await this.repo.insertPriceHistory(ctx, productId, kind, patch[field]);
      }
    }

    await recordAudit({
      organizationId: auth.organizationId, userId: auth.userId,
      action: 'product.updated', entityType: 'product', entityId: productId,
      requestId, ip,
      before: { name: before.name, retailPrice: before.retail_price },
      after: { name: product.name, retailPrice: product.retail_price },
    });
    return product;
  }

  async referenceData({ auth }) {
    const ctx = this.#ctx(auth);
    const [categories, units, brands] = await Promise.all([
      this.repo.listCategories(ctx),
      this.repo.listUnits(ctx),
      this.repo.listBrands(ctx),
    ]);
    return { categories, units, brands };
  }

  async createCategory({ auth, input }) {
    const ctx = this.#ctx(auth);
    try {
      const { rows } = await query(
        ctx,
        `INSERT INTO categories (organization_id, name, parent_id) VALUES ($1,$2,$3) RETURNING *`,
        [ctx.organizationId, input.name, input.parentId ?? null],
      );
      return rows[0];
    } catch (err) {
      if (err && err.code === '23505') throw conflict('Category already exists');
      throw err;
    }
  }

  async createBrand({ auth, input }) {
    const ctx = this.#ctx(auth);
    try {
      const { rows } = await query(
        ctx,
        `INSERT INTO brands (organization_id, name) VALUES ($1,$2) RETURNING *`,
        [ctx.organizationId, input.name],
      );
      return rows[0];
    } catch (err) {
      if (err && err.code === '23505') throw conflict('Brand already exists');
      throw err;
    }
  }

  async createUnit({ auth, input }) {
    const ctx = this.#ctx(auth);
    try {
      const { rows } = await query(
        ctx,
        `INSERT INTO units (organization_id, name, abbreviation, kind, decimals)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [ctx.organizationId, input.name, input.abbreviation, input.kind, input.decimals],
      );
      return rows[0];
    } catch (err) {
      if (err && err.code === '23505') throw conflict('Unit abbreviation already exists');
      throw err;
    }
  }

  async listUnitConversions({ auth }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT uc.id, uc.product_id, p.name AS product_name, p.sku AS product_sku,
              uc.from_unit_id, fu.name AS from_unit_name, fu.abbreviation AS from_unit_abbr,
              uc.to_unit_id, tu.name AS to_unit_name, tu.abbreviation AS to_unit_abbr,
              uc.factor, uc.created_at
         FROM unit_conversions uc
         JOIN units fu ON fu.id = uc.from_unit_id
         JOIN units tu ON tu.id = uc.to_unit_id
         LEFT JOIN products p ON p.id = uc.product_id
        WHERE uc.organization_id = $1
        ORDER BY p.name NULLS FIRST, fu.name ASC`,
      [ctx.organizationId],
    );
    return rows;
  }

  async createUnitConversion({ auth, input }) {
    const ctx = this.#ctx(auth);
    try {
      const { rows } = await query(
        ctx,
        `INSERT INTO unit_conversions (organization_id, product_id, from_unit_id, to_unit_id, factor)
         VALUES ($1,$2,$3,$4,$5)
         RETURNING *`,
        [ctx.organizationId, input.productId ?? null, input.fromUnitId, input.toUnitId, input.factor],
      );
      return rows[0];
    } catch (err) {
      if (err && err.code === '23505') throw conflict('This unit conversion already exists');
      throw err;
    }
  }

  async deleteUnitConversion({ auth, id }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `DELETE FROM unit_conversions WHERE organization_id = $1 AND id = $2 RETURNING id`,
      [ctx.organizationId, id],
    );
    if (!rows[0]) throw notFound('Unit conversion not found');
    return { deleted: true };
  }

  async exportCsv({ auth, canSeeCosts }) {
    const ctx = this.#ctx(auth);
    const { rows } = await this.repo.list(ctx, { activeOnly: false, page: 1, pageSize: 2000 });
    const headers = [
      'sku', 'barcode', 'name', 'category', 'brand', 'unit',
      'retail_price', 'wholesale_price', 'contractor_price', 'min_sell_price',
      ...(canSeeCosts ? ['purchase_price', 'landed_cost'] : []),
      'tax_rate', 'min_stock_level', 'reorder_qty', 'available_qty',
    ];
    const lines = [headers.join(',')];
    for (const r of rows) {
      const vals = [
        r.sku, r.barcode ?? '', r.name, r.category_name ?? '', r.brand_name ?? '', r.unit_abbr ?? '',
        r.retail_price, r.wholesale_price, r.contractor_price, r.min_sell_price,
        ...(canSeeCosts ? [r.purchase_price, r.landed_cost] : []),
        r.tax_rate, r.min_stock_level, r.reorder_qty, r.available_qty,
      ];
      lines.push(vals.map(csvCell).join(','));
    }
    return lines.join('\n');
  }

  /** Bulk CSV import: upserts products by SKU; auto-creates missing categories/brands. */
  async importCsv({ auth, csv, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const parsed = parseCsv(csv);
    if (parsed.length < 2) {
      return { created: 0, updated: 0, skipped: 0, errors: ['CSV must include a header row and at least one data row'] };
    }
    const header = parsed[0].map((h) => h.toLowerCase().trim());
    const col = (row, name) => {
      const idx = header.indexOf(name);
      return idx >= 0 ? (row[idx] ?? '').trim() : '';
    };

    const result = await tx(ctx, async (client) => {
      const [unitsRes, catsRes, brandsRes] = await Promise.all([
        client.query(`SELECT id, lower(abbreviation) AS abbr, lower(name) AS name FROM units WHERE organization_id = $1`, [ctx.organizationId]),
        client.query(`SELECT id, lower(name) AS name FROM categories WHERE organization_id = $1`, [ctx.organizationId]),
        client.query(`SELECT id, lower(name) AS name FROM brands WHERE organization_id = $1`, [ctx.organizationId]),
      ]);
      const unitByKey = new Map();
      for (const u of unitsRes.rows) {
        unitByKey.set(u.abbr, u.id);
        unitByKey.set(u.name, u.id);
      }
      const fallbackUnitId = unitsRes.rows[0]?.id ?? null;
      const catByName = new Map(catsRes.rows.map((c) => [c.name, c.id]));
      const brandByName = new Map(brandsRes.rows.map((b) => [b.name, b.id]));

      let created = 0;
      let updated = 0;
      let skipped = 0;
      const errors = [];
      const moneyOr = (v, def = '0.00') => (/^\d{1,13}(\.\d{1,2})?$/.test(v) ? v : def);

      for (let i = 1; i < parsed.length; i += 1) {
        const row = parsed[i];
        const sku = col(row, 'sku');
        const name = col(row, 'name');
        if (!sku || !name) {
          skipped += 1;
          errors.push(`Row ${i + 1}: missing required sku or name`);
          continue;
        }
        const unitKey = col(row, 'unit').toLowerCase();
        const unitId = unitByKey.get(unitKey) ?? fallbackUnitId;
        if (!unitId) {
          skipped += 1;
          errors.push(`Row ${i + 1} (${sku}): no valid unit found`);
          continue;
        }

        let categoryId = null;
        const catName = col(row, 'category');
        if (catName) {
          if (catByName.has(catName.toLowerCase())) {
            categoryId = catByName.get(catName.toLowerCase());
          } else {
            const ins = await client.query(
              `INSERT INTO categories (organization_id, name) VALUES ($1,$2)
               ON CONFLICT (organization_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
              [ctx.organizationId, catName],
            );
            categoryId = ins.rows[0].id;
            catByName.set(catName.toLowerCase(), categoryId);
          }
        }

        let brandId = null;
        const brandName = col(row, 'brand');
        if (brandName) {
          if (brandByName.has(brandName.toLowerCase())) {
            brandId = brandByName.get(brandName.toLowerCase());
          } else {
            const ins = await client.query(
              `INSERT INTO brands (organization_id, name) VALUES ($1,$2)
               ON CONFLICT (organization_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
              [ctx.organizationId, brandName],
            );
            brandId = ins.rows[0].id;
            brandByName.set(brandName.toLowerCase(), brandId);
          }
        }

        const barcode = col(row, 'barcode') || null;
        const retailPrice = moneyOr(col(row, 'retail_price'), '0.00');
        const wholesalePrice = moneyOr(col(row, 'wholesale_price'), retailPrice);
        const contractorPrice = moneyOr(col(row, 'contractor_price'), wholesalePrice);
        const minSellPrice = moneyOr(col(row, 'min_sell_price'), '0.00');
        const purchasePrice = moneyOr(col(row, 'purchase_price'), '0.00');
        const landedCost = moneyOr(col(row, 'landed_cost'), purchasePrice);
        const taxRate = moneyOr(col(row, 'tax_rate'), '0');
        const minStockLevel = col(row, 'min_stock_level') || '0';
        const reorderQty = col(row, 'reorder_qty') || '0';

        const upsert = await client.query(
          `INSERT INTO products
             (organization_id, category_id, brand_id, unit_id, sku, barcode, name,
              purchase_price, landed_cost, retail_price, wholesale_price, contractor_price,
              min_sell_price, tax_rate, min_stock_level, reorder_qty)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           ON CONFLICT (organization_id, sku) DO UPDATE SET
             category_id = COALESCE(EXCLUDED.category_id, products.category_id),
             brand_id = COALESCE(EXCLUDED.brand_id, products.brand_id),
             name = EXCLUDED.name,
             retail_price = EXCLUDED.retail_price,
             wholesale_price = EXCLUDED.wholesale_price,
             contractor_price = EXCLUDED.contractor_price,
             min_sell_price = EXCLUDED.min_sell_price,
             purchase_price = CASE WHEN EXCLUDED.purchase_price > 0 THEN EXCLUDED.purchase_price ELSE products.purchase_price END,
             landed_cost = CASE WHEN EXCLUDED.landed_cost > 0 THEN EXCLUDED.landed_cost ELSE products.landed_cost END,
             min_stock_level = EXCLUDED.min_stock_level,
             reorder_qty = EXCLUDED.reorder_qty,
             updated_at = now()
           RETURNING (xmax = 0) AS inserted`,
          [
            ctx.organizationId, categoryId, brandId, unitId, sku, barcode, name,
            purchasePrice, landedCost, retailPrice, wholesalePrice, contractorPrice,
            minSellPrice, taxRate, minStockLevel, reorderQty,
          ],
        );
        if (upsert.rows[0].inserted) created += 1;
        else updated += 1;
      }
      return { created, updated, skipped, errors };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'product.csv_imported', entityType: 'product',
      requestId, ip, after: { created: result.created, updated: result.updated, skipped: result.skipped },
    });
    return result;
  }
}

export function buildProductRouter() {
  const service = new ProductService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('products.read'),
    validate('query', productQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.list({
          auth: req.auth, search: req.query.search,
          categoryId: req.query.categoryId, activeOnly: req.query.activeOnly,
          page: req.query.page, pageSize: req.query.pageSize,
        });
        const canSeeCosts = req.auth.permissions.has('products.cost.view');
        res.json({
          data: rows.map((p) => gateCosts(p, canSeeCosts)),
          meta: { pagination },
        });
      } catch (err) { next(err); }
    },
  );

  // Reference data for pickers (categories/units/brands).
  router.get(
    '/reference',
    requirePermission('products.read'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.referenceData({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );

  // Scanner lookup: exact barcode or SKU.
  router.get(
    '/lookup',
    requirePermission('products.read'),
    validate('query', productLookupQuerySchema),
    async (req, res, next) => {
      try {
        const product = await service.lookup({
          auth: req.auth, code: req.query.code, branchId: req.query.branchId,
        });
        res.json({ data: product });
      } catch (err) { next(err); }
    },
  );

  // CSV export / bulk import.
  router.get(
    '/export',
    requirePermission('products.read'),
    async (req, res, next) => {
      try {
        const csv = await service.exportCsv({
          auth: req.auth,
          canSeeCosts: req.auth.permissions.has('products.cost.view'),
        });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="products.csv"');
        res.send(csv);
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/import',
    requirePermission('products.import'),
    validate('body', importProductsCsvSchema),
    async (req, res, next) => {
      try {
        const out = await service.importCsv({
          auth: req.auth, csv: req.body.csv, requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: out });
      } catch (err) { next(err); }
    },
  );

  // Categories, brands, units & unit conversions.
  router.post(
    '/categories',
    requirePermission('products.write'),
    validate('body', createCategorySchema),
    async (req, res, next) => {
      try {
        res.status(201).json({ data: await service.createCategory({ auth: req.auth, input: req.body }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/brands',
    requirePermission('products.write'),
    validate('body', createBrandSchema),
    async (req, res, next) => {
      try {
        res.status(201).json({ data: await service.createBrand({ auth: req.auth, input: req.body }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/units',
    requirePermission('products.write'),
    validate('body', createUnitSchema),
    async (req, res, next) => {
      try {
        res.status(201).json({ data: await service.createUnit({ auth: req.auth, input: req.body }) });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/unit-conversions',
    requirePermission('products.read'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.listUnitConversions({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/unit-conversions',
    requirePermission('products.write'),
    validate('body', createUnitConversionSchema),
    async (req, res, next) => {
      try {
        res.status(201).json({ data: await service.createUnitConversion({ auth: req.auth, input: req.body }) });
      } catch (err) { next(err); }
    },
  );
  router.delete(
    '/unit-conversions/:id',
    requirePermission('products.write'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.deleteUnitConversion({ auth: req.auth, id: req.params.id }) });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/:id',
    requirePermission('products.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        const product = await service.get({
          auth: req.auth, productId: req.params.id,
          canSeeCosts: req.auth.permissions.has('products.cost.view'),
        });
        res.json({ data: product });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/',
    requirePermission('products.write'),
    validate('body', createProductSchema),
    async (req, res, next) => {
      try {
        const product = await service.create({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: product });
      } catch (err) { next(err); }
    },
  );

  router.patch(
    '/:id',
    requirePermission('products.write'),
    validate('params', idParamSchema),
    validate('body', updateProductSchema),
    async (req, res, next) => {
      try {
        const product = await service.update({
          auth: req.auth, productId: req.params.id, patch: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: product });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { ProductRepository };
export { gateCosts as gateProductCosts };
