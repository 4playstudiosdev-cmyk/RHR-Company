const svc = require('../services/products.service');
const stockSvc = require('../services/productStock.service');
const { success, error } = require('../utils/response');
const { pgrestGet } = require('../utils/directQuery');
const { featuresOf } = require('../middleware/feature.middleware');

// Each branch (KHI/HYD/SUK) keeps its own product catalog and stock —
// everyone (customer, salesman, branch_admin) is scoped to their own
// company_id. super_admin defaults to their own branch too (so their view
// isn't every branch's rows merged together), but can look at any other
// branch by passing ?company_id= — a camera feed they switch, not a
// blended view. Only falls through to "see everything" if a super_admin
// account has no home branch of its own.
function resolveCompanyId(req) {
  if (req.user.role === 'super_admin') return req.query.company_id || req.user.company_id || null;
  return req.user.company_id;
}

// Whose rate-tier / custom prices get baked into `price`:
//  - a customer browsing: always their own;
//  - a salesman (or admin) placing an order for a customer: that customer,
//    passed as ?customer_id= — otherwise the order screen showed the plain
//    catalog price while the server (createOrder) charged the customer's
//    own rate. The customer must be a real customer in the requester's
//    branch (super_admin: any branch).
//  - no customer_id: plain catalog price, as on the desktop Products page.
async function pricingCustomerId(req) {
  if (req.user.role === 'customer') return req.user.id;
  const requested = req.query.customer_id;
  if (!requested || !['salesman', 'driver', 'branch_admin', 'super_admin'].includes(req.user.role)) return undefined;
  // a driver only gets customer pricing with sales access switched on
  if (req.user.role === 'driver' && !(await featuresOf(req.user))?.sales_access) return undefined;
  const rows = await pgrestGet('users', { select: 'id,company_id', id: `eq.${requested}`, role: 'eq.customer' });
  const customer = rows?.[0];
  if (!customer) return undefined;
  if (req.user.role !== 'super_admin' && customer.company_id !== req.user.company_id) return undefined;
  return customer.id;
}

const getProducts = async (req, res) => {
  try {
    const { category_id, search, page, limit } = req.query;
    const customerId = await pricingCustomerId(req);
    const data = await svc.getProducts({ companyId: resolveCompanyId(req), categoryId: category_id, search, page, limit, customerId });
    return success(res, data);
  } catch (err) { return error(res, err.message); }
};

const getProductById = async (req, res) => {
  try {
    const customerId = await pricingCustomerId(req);
    const data = await svc.getProductById(req.params.id, resolveCompanyId(req), customerId);
    return success(res, data);
  } catch (err) { return error(res, err.message, 404); }
};

const createProduct = async (req, res) => {
  try {
    const { name, description, sku, price, stock_quantity, unit, category_id, image_url, company_id } = req.body;
    if (!name || !price) return error(res, 'name and price are required', 400);

    // branch_admin always creates into their own branch. super_admin can
    // target a specific branch by passing company_id, otherwise falls
    // back to their own (keeps the existing Products page working as-is
    // for the super_admin account that already has a home branch).
    const targetCompanyId = req.user.role === 'branch_admin'
      ? req.user.company_id
      : (company_id || req.user.company_id);
    if (!targetCompanyId) return error(res, 'company_id is required', 400);

    const data = await svc.createProduct({
      name, description, sku, price, stock_quantity: stock_quantity || 0,
      unit, category_id, image_url,
      company_id: targetCompanyId
    });
    if (Number(stock_quantity) && data?.id) {
      await stockSvc.logProductStock({ productId: data.id, companyId: targetCompanyId, quantity: Number(stock_quantity), balanceAfter: Number(stock_quantity), type: 'opening', note: 'Opening stock (product created)', userId: req.user.id });
    }
    return success(res, data, 'Product created', 201);
  } catch (err) { return error(res, err.message); }
};

const updateProduct = async (req, res) => {
  try {
    // super_admin can edit any branch's product — don't lock them to their
    // own company_id, otherwise editing a HYD/SUK product while logged in
    // as KHI super_admin always fails ("product not found"). Only apply the
    // company_id filter when an explicit ?company_id= is given in the query
    // (which the frontend never sends on a PUT, so this is super_admin-only).
    // branch_admin stays scoped to their own branch as before.
    const companyId = req.user.role === 'super_admin'
      ? (req.query.company_id || null)
      : req.user.company_id;
    // Stock is never overwritten by the product form — it changes only through
    // Add Stock / production / sales so the stock history adds up. An old client
    // still sending a different stock_quantity is recorded as an adjustment.
    const { stock_quantity, ...fields } = req.body || {};
    let data = await svc.updateProduct(req.params.id, companyId, fields);
    if (stock_quantity !== undefined && stock_quantity !== '' && Number(stock_quantity) !== Number(data.stock_quantity)) {
      await stockSvc.setProductStock({ productId: req.params.id, quantity: Number(stock_quantity), type: 'adjustment', note: 'Stock changed from product edit', userId: req.user.id });
      data = { ...data, stock_quantity: Number(stock_quantity) };
    }
    return success(res, data, 'Product updated');
  } catch (err) { return error(res, err.message, 404); }
};

const updateStock = async (req, res) => {
  try {
    const { quantity } = req.body;
    if (quantity === undefined) return error(res, 'quantity is required', 400);
    const companyId = req.user.role === 'super_admin'
      ? (req.query.company_id || null)
      : req.user.company_id;
    const own = await svc.getProductById(req.params.id, companyId).catch(() => null);
    if (!own) return error(res, 'Product not found', 404);
    await stockSvc.setProductStock({ productId: req.params.id, quantity: Number(quantity), type: 'adjustment', note: req.body.note || 'Stock set manually', userId: req.user.id });
    return success(res, { ...own, stock_quantity: Number(quantity) }, 'Stock updated');
  } catch (err) { return error(res, err.message, 404); }
};

// POST /products/:id/stock-add { quantity, date?, note? } — Products panel "Add Stock".
// + adds bags (Stock In), - removes (adjustment). Recorded in the stock history.
const addStock = async (req, res) => {
  try {
    const qty = Number(req.body.quantity);
    if (!qty) return error(res, 'Enter a quantity (+ to add, − to remove)', 400);
    const companyId = req.user.role === 'super_admin' ? (req.query.company_id || null) : req.user.company_id;
    const own = await svc.getProductById(req.params.id, companyId).catch(() => null);
    if (!own) return error(res, 'Product not found', 404);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || '')) ? req.body.date : null;
    const note = String(req.body.note || '').trim().slice(0, 200) || (qty > 0 ? 'Stock added' : 'Stock removed');
    const next = await stockSvc.moveProductStock({ productId: own.id, delta: qty, type: qty > 0 ? 'manual' : 'adjustment', note, date, userId: req.user.id });
    return success(res, { ...own, stock_quantity: next }, qty > 0 ? 'Stock added' : 'Stock removed');
  } catch (err) { return error(res, err.message); }
};

// GET /products/:id/stock-history?from=&to= — every stock movement of one product.
const getStockHistory = async (req, res) => {
  try {
    const data = await svc.getStockHistory(req.params.id, req.query);
    return success(res, data);
  } catch (err) { return error(res, err.message); }
};

// GET /products/deleted?company_id= — products removed from the catalogue (is_active = false)
const getDeletedProducts = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const data = await pgrestGet('products', { select: 'id,name,unit,price,stock_quantity,company_id,categories(name)', is_active: 'eq.false', order: 'name.asc', ...(companyId ? { company_id: `eq.${companyId}` } : {}) });
    return success(res, data || []);
  } catch (err) { return error(res, err.message); }
};

const deleteProduct = async (req, res) => {
  try {
    const companyId = req.user.role === 'super_admin'
      ? (req.query.company_id || null)
      : req.user.company_id;
    const data = await svc.deleteProduct(req.params.id, companyId);
    return success(res, data, 'Product deleted');
  } catch (err) { return error(res, err.message, 404); }
};

// GET /api/v1/products/reports/stock — in/out/closing balance per product
const getStockReport = async (req, res) => {
  try {
    const { from, to } = req.query;
    const companyId = resolveCompanyId(req);
    if (!companyId) return error(res, 'company_id is required', 400);
    const data = await svc.getStockReport({ companyId, from, to });
    return success(res, data);
  } catch (err) { return error(res, err.message); }
};

module.exports = { getProducts, getProductById, createProduct, updateProduct, updateStock, addStock, getStockHistory, getDeletedProducts, deleteProduct, getStockReport };
