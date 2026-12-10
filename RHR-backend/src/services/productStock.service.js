// Finished-product stock: every change goes through moveProductStock so the
// product's stock_quantity and its history (product_stock_logs) always agree.
// Stock MAY go below zero — an order can be delivered without stock on hand
// (production isn't entered yet); the minus shows in Products and the Stock Report.
const { pgrestGet, pgrestPatch, pgrestPost } = require('../utils/directQuery');

const pkToday = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);

// delta: + adds stock, - removes it. Returns the new stock.
async function moveProductStock({ productId, delta, type, refType = null, refId = null, note = null, date = null, userId = null }) {
  const d = Number(delta);
  if (!productId || !d) return null;
  const rows = await pgrestGet('products', { select: 'id,company_id,stock_quantity', id: `eq.${productId}` });
  const p = rows?.[0];
  if (!p) return null;
  const next = Math.round((Number(p.stock_quantity || 0) + d) * 1000) / 1000;
  await pgrestPatch('products', { id: `eq.${productId}` }, { stock_quantity: next });
  await logProductStock({ productId, companyId: p.company_id, quantity: d, balanceAfter: next, type, refType, refId, note, date, userId });
  return next;
}

// Set stock to an exact number (Opening Balances page, old "edit stock" calls):
// recorded as the difference so the history still adds up.
async function setProductStock({ productId, quantity, type = 'adjustment', note = null, date = null, userId = null }) {
  const rows = await pgrestGet('products', { select: 'stock_quantity', id: `eq.${productId}` });
  if (!rows?.[0]) return null;
  const delta = Number(quantity) - Number(rows[0].stock_quantity || 0);
  if (!delta) return Number(quantity);
  return moveProductStock({ productId, delta, type, note, date, userId });
}

// History row only (stock already changed elsewhere, e.g. a new product's opening stock).
// Never fails the caller — if the table isn't there yet the stock change still stands.
async function logProductStock({ productId, companyId, quantity, balanceAfter = null, type, refType = null, refId = null, note = null, date = null, userId = null }) {
  try {
    await pgrestPost('product_stock_logs', {
      product_id: productId, company_id: companyId || null, quantity: Number(quantity),
      balance_after: balanceAfter, movement_type: type, reference_type: refType, reference_id: refId,
      note, logged_date: date || pkToday(), created_by: userId || null,
    });
  } catch (e) {
    console.error('product_stock_logs write failed:', e.message);
  }
}

module.exports = { moveProductStock, setProductStock, logProductStock, pkToday };
