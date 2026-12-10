const { pgrestGet, pgrestPost, pgrestPatch } = require('../utils/directQuery');

// Fixed merchandising order every product listing (customer catalogue,
// salesman New Order/Products browse, admin Products/Orders) should lead
// with — top sellers first, grouped by line, with each product's own
// weight variants (e.g. Patlo Sealer 1KG/2KG/5KG/10KG) immediately
// following it rather than scattered alphabetically. Matched by prefix
// (lowercased) so a variant's weight suffix, or a product name that's
// grown a bit (e.g. "Readicam Tile Bond" vs "...100% Quality"), still
// lands in the right slot. Anything not listed here keeps its existing
// relative order, appended after everything that is.
const PRODUCT_PRIORITY_PREFIXES = [
  'readymix tile bond 150%',
  'readicam tile bond',
  'stylo plus tile bond',
  'total tile bond',
  'tile stone bond',
  'super sonex tile bond',
  'sani star tile bond',
  'super stylo tile bond',
  'easy fix tile bond',
  'strong hi-mix bond',
  'new stylish grout',
  'total tile grout',
  'strong hi-mix grout',
  'aqua shield',
  'readymix patlo',
  'patlo sealer',
  'mapro white cement',
  'mapro gray cement',
  'plaster of paris',
];

// Category comes first: every Tile Bond product, then every Grout
// product, then everything else — same order as the category tabs. Matched
// by name fragment, like orderQtyRules.js, so it works per branch.
// A row with no category (e.g. a recipe whose product isn't in the
// catalog) falls back to its own name, so it still lands in the right group.
function categoryRank(product) {
  const c = String(product.categories?.name || '').toLowerCase();
  if (c.includes('tile bond')) return 0;
  if (c.includes('grout')) return 1;
  if (c) return 2;
  const n = String(product.name || '').toLowerCase();
  if (n.includes('bond')) return 0;
  if (n.includes('grout')) return 1;
  return 2;
}

function sortByMerchandisingOrder(products) {
  const indexed = products.map((p, i) => ({ p, i }));
  indexed.sort((a, b) => {
    const catA = categoryRank(a.p);
    const catB = categoryRank(b.p);
    if (catA !== catB) return catA - catB;
    const nameA = (a.p.name || '').toLowerCase();
    const nameB = (b.p.name || '').toLowerCase();
    const prioA = PRODUCT_PRIORITY_PREFIXES.findIndex((prefix) => nameA.startsWith(prefix));
    const prioB = PRODUCT_PRIORITY_PREFIXES.findIndex((prefix) => nameB.startsWith(prefix));
    const rankA = prioA === -1 ? PRODUCT_PRIORITY_PREFIXES.length : prioA;
    const rankB = prioB === -1 ? PRODUCT_PRIORITY_PREFIXES.length : prioB;
    if (rankA !== rankB) return rankA - rankB;
    if (rankA === PRODUCT_PRIORITY_PREFIXES.length) return a.i - b.i; // unlisted: keep original order
    // Same priority slot (e.g. two weight variants of the same line) —
    // smaller weight first (1KG before 5KG), falling back to original order.
    const weightA = parseInt((nameA.match(/(\d+)\s*kg/) || [])[1], 10) || 0;
    const weightB = parseInt((nameB.match(/(\d+)\s*kg/) || [])[1], 10) || 0;
    if (weightA !== weightB) return weightA - weightB;
    return a.i - b.i;
  });
  return indexed.map((x) => x.p);
}

// Routed entirely through the pgrestGet/pgrestPost/pgrestPatch raw-https
// bypass (see utils/directQuery.js) instead of plain supabase-js — this
// file was never migrated for the documented Railway/supabase-js bug
// (silent empty reads, "RLS violation"-looking write failures), which is
// what made product creation and the category dropdown work for Karachi
// (presumably by chance/timing) and fail for Hyderabad/Sukkur.

// Same flat-PKR-10 rate-tier adjustment and per-customer custom-price
// override orders.service.js's createOrder actually charges — mirrored
// here so a customer browsing the catalogue sees the exact price they'll
// be charged, instead of always seeing the plain catalog price and only
// finding out about their discount/custom rate once an order is placed.
const RATE_TIER_ADJUSTMENT = { manual: 0, discount: -10, premium: 10 };

async function applyCustomerPricing(products, customerId) {
  if (!customerId || !products.length) return products;
  const [customerRows, customPrices] = await Promise.all([
    pgrestGet('users', { select: 'rate_tier', id: `eq.${customerId}` }),
    pgrestGet('customer_product_prices', {
      select: 'product_id,price',
      customer_id: `eq.${customerId}`,
      product_id: `in.(${products.map(p => p.id).join(',')})`,
    }),
  ]);
  const tierAdjustment = RATE_TIER_ADJUSTMENT[customerRows?.[0]?.rate_tier] || 0;
  const customPriceByProduct = Object.fromEntries((customPrices || []).map(c => [c.product_id, Number(c.price)]));
  return products.map(p => ({
    ...p,
    catalog_price: Number(p.price),
    price: p.id in customPriceByProduct
      ? customPriceByProduct[p.id]
      : Math.max(0, Number(p.price) + tierAdjustment),
  }));
}

async function getProducts({ companyId, categoryId, search, page = 1, limit = 20, customerId }) {
  const params = {
    select: '*,categories(name)',
    or: '(is_active.eq.true,is_active.is.null)',
    order: 'name.asc',
  };
  if (companyId)  params.company_id = `eq.${companyId}`;
  if (categoryId) params.category_id = `eq.${categoryId}`;
  if (search)     params.name = `ilike.*${search}*`;

  // Sorted in-app (not via the DB `order`) to apply the fixed
  // merchandising order above, which a plain `ORDER BY name` can't
  // express — fetched in full first (this catalog is small enough per
  // branch that "all of it" and "a page of it" are the same cost) so the
  // sort sees every row before the requested page gets sliced off.
  const all = sortByMerchandisingOrder(await pgrestGet('products', params) || []);
  const start = (page - 1) * limit;
  const pageOfProducts = await applyCustomerPricing(all.slice(start, start + limit), customerId);
  return { products: pageOfProducts, total: all.length, page, limit };
}

async function getProductById(id, companyId, customerId) {
  const params = {
    select: '*,categories(name)',
    id: `eq.${id}`,
    or: '(is_active.eq.true,is_active.is.null)',
  };
  if (companyId) params.company_id = `eq.${companyId}`;
  const rows = await pgrestGet('products', params);
  if (!rows?.[0]) throw new Error('Product not found');
  const [priced] = await applyCustomerPricing([rows[0]], customerId);
  return priced;
}

async function createProduct(productData) {
  const [data] = await pgrestPost('products', { ...productData, is_active: true });
  return data;
}

async function updateProduct(id, companyId, updates) {
  const filter = { id: `eq.${id}` };
  if (companyId) filter.company_id = `eq.${companyId}`;
  const data = await pgrestPatch('products', filter, updates);
  if (!data?.[0]) throw new Error('Product not found or access denied');
  return data[0];
}

async function updateStock(id, companyId, quantity) {
  const filter = { id: `eq.${id}` };
  if (companyId) filter.company_id = `eq.${companyId}`;
  const data = await pgrestPatch('products', filter, { stock_quantity: quantity });
  if (!data?.[0]) throw new Error('Product not found');
  return data[0];
}

async function deleteProduct(id, companyId) {
  const filter = { id: `eq.${id}` };
  if (companyId) filter.company_id = `eq.${companyId}`;
  const data = await pgrestPatch('products', filter, { is_active: false });
  if (!data?.[0]) throw new Error('Product not found');
  return { deleted: true };
}

// Finished-goods stock report, built from the stock history (product_stock_logs):
//   Opening (everything before `from`) + In − Out (inside the range) = Closing.
// In  = stock added (Products → Add Stock / opening), production, transfers received, invoices deleted.
// Out = delivered sales (and their edits), transfers sent, removals / reverted production.
// Closing may be negative: goods delivered without stock entered.
async function fetchStockLogs(filter) {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await pgrestGet('product_stock_logs', { select: 'id,product_id,quantity,movement_type,logged_date,note,reference_type,reference_id,balance_after,created_at', ...filter, order: 'logged_date.asc,created_at.asc', limit: '1000', offset: String(offset) });
    rows.push(...(page || []));
    if (!page || page.length < 1000) break;
  }
  return rows;
}

async function getStockReport({ companyId, from, to }) {
  const products = await pgrestGet('products', {
    select: 'id,name,unit,stock_quantity,categories(name)',
    company_id: `eq.${companyId}`,
    or: '(is_active.eq.true,is_active.is.null)',
    order: 'name.asc',
  });
  const logs = await fetchStockLogs({ company_id: `eq.${companyId}`, ...(to ? { logged_date: `lte.${to}` } : {}) });
  const by = {};
  const row = (id) => (by[id] = by[id] || { opening: 0, in_production: 0, in_manual: 0, in_transfer: 0, in_returned: 0, out_sales: 0, out_transfer: 0, out_other: 0 });
  for (const l of logs) {
    const r = row(l.product_id); const q = Number(l.quantity);
    if (from && l.logged_date < from) { r.opening += q; continue; }
    const t = l.movement_type;
    if (q > 0) {
      if (t === 'production' || t === 'production_edit') r.in_production += q;
      else if (t === 'transfer_in') r.in_transfer += q;
      else if (t === 'invoice_deleted' || t === 'order_edit') r.in_returned += q;
      else r.in_manual += q;
    } else {
      if (t === 'sale' || t === 'order_edit') r.out_sales += -q;
      else if (t === 'transfer_out') r.out_transfer += -q;
      else r.out_other += -q;
    }
  }
  const r2 = (n) => Math.round(n * 1000) / 1000;
  return (products || []).map((p) => {
    const r = row(p.id);
    const stockIn = r.in_production + r.in_manual + r.in_transfer + r.in_returned;
    const stockOut = r.out_sales + r.out_transfer + r.out_other;
    return {
      id: p.id, name: p.name, unit: p.unit, category: p.categories?.name || null,
      opening: r2(r.opening),
      stockIn: r2(stockIn), stockOut: r2(stockOut),
      in_production: r2(r.in_production), in_manual: r2(r.in_manual), in_transfer: r2(r.in_transfer), in_returned: r2(r.in_returned),
      out_sales: r2(r.out_sales), out_transfer: r2(r.out_transfer), out_other: r2(r.out_other),
      closingBalance: r2(r.opening + stockIn - stockOut),
      current_stock: Number(p.stock_quantity) || 0,
    };
  });
}

// Every movement of one product with a running balance (opening first when `from` is set).
async function getStockHistory(productId, { from, to } = {}) {
  const logs = await fetchStockLogs({ product_id: `eq.${productId}`, ...(to ? { logged_date: `lte.${to}` } : {}) });
  let bal = 0; let opening = 0; const rows = [];
  for (const l of logs) {
    const q = Number(l.quantity); bal = Math.round((bal + q) * 1000) / 1000;
    if (from && l.logged_date < from) { opening = bal; continue; }
    rows.push({ id: l.id, date: l.logged_date, type: l.movement_type, note: l.note, in: q > 0 ? q : 0, out: q < 0 ? -q : 0, balance: bal, reference_type: l.reference_type, reference_id: l.reference_id });
  }
  return { opening, rows, closing: bal };
}

module.exports = { getProducts, getProductById, createProduct, updateProduct, updateStock, deleteProduct, getStockReport, getStockHistory, sortByMerchandisingOrder };
